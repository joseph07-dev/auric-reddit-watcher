import { config, validateConfig } from "./config";
import { fetchNewPosts, ensureLoggedIn, closeBrowser, redditRequestCount } from "./reddit";
import { isRedditPausedMessage, jitteredDelay } from "./redditLimits";
import { classifyPost } from "./classify";
import { notifyLead, notifySystem } from "./discord";
import { initDb, hasSeen, markSeen, isPrimed, markPrimed, upsertLead } from "./db";
import { preflight } from "./preflight";

function log(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Authors that aren't real people to reach out to.
function isReachableAuthor(author: string): boolean {
  if (!author) return false;
  const lower = author.toLowerCase();
  return lower !== "[deleted]" && lower !== "automoderator";
}

async function pollSubreddit(subreddit: string): Promise<void> {
  const posts = await fetchNewPosts(subreddit, config.postsPerPoll);
  const seenFlags = await Promise.all(posts.map((post) => hasSeen(post.id)));
  const unseen = posts.filter((_, i) => !seenFlags[i]);

  // Priming only applies to the "new" listing: there the startup backlog is
  // noise. For "hot"/"top" the current listing IS the content we want to
  // classify, so we process it from the very first poll.
  if (config.redditListing === "new" && !(await isPrimed(subreddit))) {
    // First time seeing this subreddit: record the current front page as a
    // baseline without notifying, so startup doesn't dump a backlog of leads.
    for (const post of unseen) {
      await markSeen(post.id, subreddit, post.created_utc);
    }
    await markPrimed(subreddit);
    log(`Primed r/${subreddit} with ${unseen.length} existing posts (no leads captured).`);
    return;
  }

  for (const post of unseen) {
    await markSeen(post.id, subreddit, post.created_utc);

    try {
      const classification = await classifyPost(post);
      if (!classification.worthy) {
        log(`Skipped: r/${subreddit} "${post.title}" — ${classification.reason}`);
      } else if (!isReachableAuthor(post.author)) {
        log(`Worthy but unreachable author (${post.author}): r/${subreddit} "${post.title}"`);
      } else {
        // Store the person as a lead; only a brand-new lead triggers a Discord
        // ping, so we never notify twice for the same author.
        const isNewLead = await upsertLead(post, classification);
        if (isNewLead) {
          await notifyLead(post, classification);
          log(`Lead: u/${post.author} (r/${subreddit}) — ${classification.reason}`);
        } else {
          log(`Already a lead: u/${post.author} (r/${subreddit}) — skipped notification.`);
        }
      }
    } catch (err) {
      log(`Error processing post ${post.id} in r/${subreddit}: ${(err as Error).message}`);
    }

    // small pacing delay to stay well under Reddit/NVIDIA/Discord rate limits
    await sleep(1000);
  }
}

// When each subreddit is next eligible, keyed by name. Everything starts at 0
// so the first pass covers the whole list, then each falls into its own cadence.
const nextDueAt = new Map<string, number>();

// --- failure-path health tracking ---
// The service runs `while (true)` and swallows every error, so without this a
// total outage (expired Reddit session, dead gateway, deleted webhook) leaves
// a green container logging failures forever that nobody hears about. All of
// this is inert while polls keep succeeding.
const health = {
  // Seeded at startup: the first pass legitimately takes a while, and must not
  // look like a stall.
  lastSuccessAt: Date.now(),
  consecutiveFailures: 0,
  lastSystemAlertAt: 0,
};

function recordSuccess(): void {
  health.lastSuccessAt = Date.now();
  health.consecutiveFailures = 0;
  // A working poll means the block has lifted; the next one starts over at the
  // shortest delay instead of staying parked at the previous maximum.
  redditBlockStreak = 0;
}

function recordFailure(): void {
  health.consecutiveFailures++;
}

function systemAlertDue(): boolean {
  return Date.now() - health.lastSystemAlertAt >= config.systemAlertCooldownMinutes * 60_000;
}

// Checked once per scheduler tick. Returns nothing; alerts and the optional
// exit are the only side effects.
async function checkHealth(): Promise<void> {
  const now = Date.now();
  const silentForHours = (now - health.lastSuccessAt) / 3_600_000;

  // Exit is evaluated independently of the alert thresholds, so
  // STALL_EXIT_AFTER_HOURS means exactly what it says even when it is set
  // lower than STALL_ALERT_HOURS.
  if (config.stallExitAfterHours > 0 && silentForHours > config.stallExitAfterHours) {
    const msg =
      `No successful poll for ${silentForHours.toFixed(1)}h ` +
      `(limit ${config.stallExitAfterHours}h). Exiting so the container can restart.`;
    log(msg);
    await notifySystem(msg);
    await closeBrowser();
    process.exit(1);
  }

  const stalled = silentForHours > config.stallAlertHours;
  const failing = health.consecutiveFailures >= config.consecutiveFailureLimit;
  if (!stalled && !failing) return;

  if (!systemAlertDue()) return;

  const reason = stalled
    ? `No successful poll for ${silentForHours.toFixed(1)}h ` +
      `(alert threshold ${config.stallAlertHours}h). Last log lines above show the cause; ` +
      `if every listing redirects to /login, the Reddit session has expired.`
    : `${health.consecutiveFailures} consecutive failed polls ` +
      `(threshold ${config.consecutiveFailureLimit}).`;

  health.lastSystemAlertAt = now;
  await notifySystem(reason);
  log(`ALERT sent: ${reason}`);
}

// --- Reddit rejection pause (rate limit or full IP block) ---
// When Reddit starts refusing requests, the natural reaction of this loop
// (fail, retry in 5 minutes, fail again) makes it worse: 35 more requests
// deepens a rejection that only lifts with silence. So a rejection stops the
// entire pass instead of one subreddit, and the delay doubles each time.
// Observed in the field on 2026-12-09: 403 HTML -> Chrome navigation failure
// -> even /api/me.json refused, all within ~4 minutes of back-to-back polling.
let redditBlockedUntil = 0;
let redditBlockStreak = 0;

async function pauseForRedditRejection(reason: string): Promise<void> {
  redditBlockStreak++;
  // 10min, 20, 40, 80, 160, 320, capped at 6h.
  const minutes = Math.min(10 * 2 ** (redditBlockStreak - 1), 360);
  redditBlockedUntil = Date.now() + minutes * 60_000;

  // Every subreddit moves to the same instant: rescheduling only the one that
  // failed would leave the other 34 due on the next tick.
  for (const { name } of config.subreddits) nextDueAt.set(name, redditBlockedUntil);

  log(`Reddit rejection — pausing ALL polling for ${minutes}min. ${reason}`);

  if (systemAlertDue()) {
    health.lastSystemAlertAt = Date.now();
    const msg =
      `Reddit is rejecting requests from this IP (${reason.slice(0, 160)}). ` +
      `Paused all polling for ${minutes}min (rejection #${redditBlockStreak}). ` +
      `No further Reddit requests are being made until then — going quiet is ` +
      `what clears it.`;
    await notifySystem(msg);
    log(`ALERT sent: ${msg}`);
  }
}

async function pollDue(): Promise<void> {
  const now = Date.now();
  if (now < redditBlockedUntil) return;

  let polled = 0;
  for (const { name, intervalHours } of config.subreddits) {
    if ((nextDueAt.get(name) ?? 0) > now) continue;

    try {
      await pollSubreddit(name);
      recordSuccess();
      polled++;
      // Scheduled from completion, not from when it came due, so a slow poll
      // cannot make a subreddit immediately due again.
      nextDueAt.set(name, Date.now() + intervalHours * 3_600_000);
    } catch (err) {
      recordFailure();
      const message = (err as Error).message;
      log(`Error polling r/${name}: ${message}`);

      // Stop here rather than continuing down the list: the rest would fail
      // identically and only add more requests against a rejecting Reddit.
      if (isRedditPausedMessage(message)) {
        await pauseForRedditRejection(message.slice(0, 300));
        return;
      }

      // Retry soon rather than losing the whole interval. Previously this
      // rescheduled outside the catch, so one transient blip cost a full
      // 6-12h and made a recoverable outage look permanent.
      nextDueAt.set(name, Date.now() + config.retryOnErrorMinutes * 60_000);
    }

    // Jittered, not fixed: an exact 20.000s cadence across 35 subreddits is a
    // machine signature. ±25% keeps the same average volume without the rhythm.
    const gap = jitteredDelay(config.subredditSpacingSeconds * 1000);
    if (gap > 0) await sleep(gap);
  }

  if (polled > 0) {
    log(
      `Pass complete: ${polled} subreddit(s) polled, ` +
        `${redditRequestCount()} Reddit requests since start.`
    );
  }
}

async function main(): Promise<void> {
  // One message listing every config problem, instead of the import graph
  // throwing on whichever required() it reached first.
  validateConfig();

  if (config.classifierModels.length === 0) {
    log(
      "NOTE: no CLASSIFIER_MODELS set — sending no model field, so the endpoint " +
        "chooses one (llm-gateway mode). Without a gateway this will fail; set " +
        "CLASSIFIER_MODELS to an ordered list."
    );
  }

  const byInterval = new Map<number, string[]>();
  for (const { name, intervalHours } of config.subreddits) {
    byInterval.set(intervalHours, [...(byInterval.get(intervalHours) ?? []), name]);
  }
  log(`Starting Auric Reddit lead watcher. Watching ${config.subreddits.length} subreddits:`);
  for (const hours of [...byInterval.keys()].sort((a, b) => a - b)) {
    log(`  every ${hours}h: ${byInterval.get(hours)!.join(", ")}`);
  }

  // Report the state of every external dependency before doing any work.
  await preflight();
  await initDb();

  // Blocks until the browser profile holds a Reddit session. Without one every
  // listing request is answered with a redirect to the login page.
  await ensureLoggedIn();

  // Every nextDueAt starts at 0, so without this the first pass fires all 35
  // subreddits at once — and a restart re-bursts the whole list. That burst is
  // what got this IP blocked during setup (≈350 requests in 25 minutes), so the
  // initial due times are spread out instead. Seeded here, after login, so the
  // window starts counting when polling actually begins.
  const spreadMs = config.startupSpreadMinutes * 60_000;
  if (spreadMs > 0) {
    const base = Date.now();
    for (const { name } of config.subreddits) {
      nextDueAt.set(name, base + Math.floor(Math.random() * spreadMs));
    }
    log(
      `Staggering first pass across ${config.startupSpreadMinutes}min — ` +
        `${config.subreddits.length} subreddits, ~${config.subredditSpacingSeconds}s ±25% apart.`
    );
  }

  while (true) {
    await pollDue();
    await checkHealth();
    await sleep(config.schedulerTickSeconds * 1000);
  }
}

// Close Chrome on the way out, otherwise the persistent profile keeps a lock
// that makes the next container start fail.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    log(`Received ${signal}, shutting down.`);
    void closeBrowser().finally(() => process.exit(0));
  });
}

main().catch(async (err) => {
  console.error("Fatal error:", err);
  await closeBrowser();
  process.exit(1);
});
