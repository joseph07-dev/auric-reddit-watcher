import "dotenv/config";
import fs from "node:fs";
import path from "node:path";

// Checked by validateConfig() at startup rather than at import time. Reading
// these at module load meant `npm run login` — which needs neither a database
// nor a webhook — died with "Missing required env var: DATABASE_URL" before it
// could open a browser.
function required(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() === "") {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

function optional(name: string, fallback = ""): string {
  const value = process.env[name];
  // Treat a blank/whitespace value the same as unset so an empty line in .env
  // (e.g. REDDIT_USER_AGENT=) falls back instead of sending an empty string.
  return value && value.trim() !== "" ? value : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

export interface WatchedSubreddit {
  name: string;
  intervalHours: number;
}

type RedditListing = "new" | "hot" | "top";
export const LISTINGS: readonly RedditListing[] = ["new", "hot", "top"];
export const TOP_TIMES = ["hour", "day", "week", "month", "year", "all"] as const;

// Reject an out-of-range env value at startup instead of shipping it into a
// URL, where it becomes a 404 that only shows up hours later in the logs.
export function validated<T extends string>(name: string, value: T, allowed: readonly T[]): T {
  if (!allowed.includes(value)) {
    throw new Error(
      `Invalid ${name}=${JSON.stringify(value)}. Expected one of: ${allowed.join(", ")}`
    );
  }
  return value;
}

// CLASSIFIER_MODELS is a comma-separated priority list. The old singular
// CLASSIFIER_MODEL is still honoured and pinned first, so existing .env files
// keep working. An empty result means "send no model field" — the llm-gateway
// mode, where the endpoint ranks its own project list.
export function modelList(): string[] {
  const single = optional("CLASSIFIER_MODEL", "");
  const multi = optional("CLASSIFIER_MODELS", "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return [...new Set([...(single ? [single] : []), ...multi])];
}

// Entries may be a bare string (inherits defaultIntervalHours) or an object
// with its own intervalHours, so busy communities can be polled more often
// than slow ones without a separate config file.
type SubredditEntry = string | { name: string; intervalHours?: number };

const subredditsPath = path.join(__dirname, "..", "config", "subreddits.json");
const subredditsFile = JSON.parse(fs.readFileSync(subredditsPath, "utf-8")) as {
  defaultIntervalHours?: number;
  subreddits: SubredditEntry[];
};

const defaultIntervalHours = subredditsFile.defaultIntervalHours ?? 12;

const watchedSubreddits: WatchedSubreddit[] = subredditsFile.subreddits.map((entry) => {
  const name = typeof entry === "string" ? entry : entry.name;
  const intervalHours =
    typeof entry === "string" ? defaultIntervalHours : entry.intervalHours ?? defaultIntervalHours;
  if (!name) throw new Error(`Subreddit entry missing a name: ${JSON.stringify(entry)}`);
  if (!(intervalHours > 0)) {
    throw new Error(`Subreddit ${name} has a non-positive intervalHours: ${intervalHours}`);
  }
  return { name, intervalHours };
});

export const config = {
  reddit: {
    // Empty means "use the browser's own User-Agent". Overriding it with a
    // hand-written string is what made the old fetch mode detectable, so this
    // is only here as an escape hatch.
    userAgent: optional("REDDIT_USER_AGENT", ""),
  },
  browser: {
    // Persistent Chrome profile: the Reddit login survives restarts, so the
    // one-time interactive login is genuinely one-time.
    profileDir: optional("BROWSER_PROFILE_DIR", "/data/browser-profile"),
    // Headful by default. Reddit blocks headless Chrome; a real browser on a
    // virtual display (Xvfb) is what gets served actual JSON.
    headless: bool("BROWSER_HEADLESS", false),
    navigationTimeoutMs: Number(process.env.BROWSER_NAV_TIMEOUT_MS ?? 45000),
    // How long to wait at startup for a human to complete the Reddit login.
    loginWaitSeconds: Number(process.env.LOGIN_WAIT_SECONDS ?? 900),
  },
  llm: {
    // Routed through llm-gateway: it owns the NVIDIA key pool and fails over
    // when a model is retired, which is what took this service down before.
    baseUrl: optional("LLM_BASE_URL", "http://llm-gateway:8080/v1"),
    // The gateway maps this bearer token to a project profile in projects.yml.
    token: optional("LLM_TOKEN", "auric"),
  },
  // Resolved on access, not at import: validateConfig() is what reports these
  // as missing, with every problem at once, instead of the module graph
  // exploding on the first line of the first import.
  get discordWebhookUrl(): string {
    return required("DISCORD_WEBHOOK_URL");
  },
  // Neon Postgres connection string — holds dedup state and the leads table.
  get databaseUrl(): string {
    return required("DATABASE_URL");
  },
  // How often the scheduler wakes to see which subreddits are due. This is not
  // the poll rate — each subreddit has its own intervalHours.
  schedulerTickSeconds: Number(process.env.SCHEDULER_TICK_SECONDS ?? 60),
  postsPerPoll: Number(process.env.POSTS_PER_POLL ?? 25),
  // Gap between subreddits inside one pass, jittered ±25% by the scheduler.
  // The original 1000ms put all 35 requests inside ~35 seconds — that burst is
  // what tripped Reddit's network-security block during setup.
  subredditSpacingSeconds: Number(process.env.SUBREDDIT_SPACING_SECONDS ?? 20),
  // Every nextDueAt starts at 0, so the first pass fires all 35 at once and a
  // restart re-bursts the whole list. Spreading the initial due times over this
  // many minutes makes restarts gentle. 0 restores the old all-at-once behaviour.
  startupSpreadMinutes: Number(process.env.STARTUP_SPREAD_MINUTES ?? 20),
  // Which listing to poll: "new" (default), "hot", or "top".
  // "top" is scoped by redditTopTime (hour/day/week/month/year/all).
  // Validated by validateConfig(): this value is interpolated straight into a
  // URL, so a typo used to become a silently broken (or malicious) endpoint.
  redditListing: validated(
    "REDDIT_LISTING",
    (process.env.REDDIT_LISTING ?? "new") as RedditListing,
    LISTINGS
  ),
  redditTopTime: validated(
    "REDDIT_TOP_TIME",
    process.env.REDDIT_TOP_TIME ?? "day",
    TOP_TIMES
  ),
  // Ordered fallback list, tried in turn until one returns a verdict. This
  // replaces the failover llm-gateway used to provide: models retire (the
  // original outage was meta/llama-3.1-8b-instruct hitting EOL and returning
  // 410) and without a fallback one dead model takes the whole service down.
  classifierModels: modelList(),
  classifyTimeoutMs: Number(process.env.CLASSIFY_TIMEOUT_MS ?? 30000),
  // Reasoning models emit chain-of-thought before the verdict; 300 truncated
  // them mid-thought and roughly a third of posts came back unparsable.
  classifyMaxTokens: Number(process.env.CLASSIFY_MAX_TOKENS ?? 1500),

  // --- failure-path safety nets ---
  // A poll that throws retries soon instead of eating a full intervalHours
  // (6-12h). Healthy polls are unaffected: this only runs from the catch.
  retryOnErrorMinutes: Number(process.env.RETRY_ON_ERROR_MINUTES ?? 5),
  // No successful poll within this window => one "watcher is stalled" alert.
  stallAlertHours: Number(process.env.STALL_ALERT_HOURS ?? 12),
  // N consecutive failed polls => one "watcher is failing" alert.
  consecutiveFailureLimit: Number(process.env.CONSECUTIVE_FAILURE_LIMIT ?? 10),
  // System alerts are rate-limited so a broken webhook cannot spam the channel.
  systemAlertCooldownMinutes: Number(process.env.SYSTEM_ALERT_COOLDOWN_MINUTES ?? 360),
  // 0 = disabled (default). When set, a stalled watcher exits so Docker's
  // `restart: unless-stopped` gets a chance to recover it. Off by default
  // because restarting cannot fix a bad env var, and would just loop.
  stallExitAfterHours: Number(process.env.STALL_EXIT_AFTER_HOURS ?? 0),

  db: {
    // Defaults to today's behaviour (false). Set to true to verify the Neon
    // certificate chain instead of accepting it blind; only flip this after a
    // live `SELECT 1` succeeds against your own DATABASE_URL.
    rejectUnauthorized: bool("DB_SSL_REJECT_UNAUTHORIZED", false),
  },

  subreddits: watchedSubreddits,
};

// Fail startup with every configuration problem in one message rather than
// one at a time. Called from main() — not at import — so helpers that need
// neither the database nor the webhook (npm run login) still run.
export function validateConfig(): void {
  const missing = ["DATABASE_URL", "DISCORD_WEBHOOK_URL"].filter(
    (name) => !process.env[name] || process.env[name]!.trim() === ""
  );
  if (missing.length > 0) {
    throw new Error(
      `Missing required env var${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}. ` +
        `Copy .env.example to .env and fill these in.`
    );
  }

  const problems: string[] = [];
  for (const [name, raw] of [
    ["postsPerPoll", config.postsPerPoll],
    ["schedulerTickSeconds", config.schedulerTickSeconds],
    ["subredditSpacingSeconds", config.subredditSpacingSeconds],
    ["retryOnErrorMinutes", config.retryOnErrorMinutes],
    ["stallAlertHours", config.stallAlertHours],
    ["consecutiveFailureLimit", config.consecutiveFailureLimit],
    ["systemAlertCooldownMinutes", config.systemAlertCooldownMinutes],
  ] as Array<[string, number]>) {
    if (!Number.isFinite(raw) || raw <= 0) problems.push(`${name}=${raw} (must be > 0)`);
  }
  // Unlike the others this one is legitimately allowed to be 0, which means
  // "fire the first pass immediately" — the original behaviour.
  if (!Number.isFinite(config.startupSpreadMinutes) || config.startupSpreadMinutes < 0) {
    problems.push(`startupSpreadMinutes=${config.startupSpreadMinutes} (must be >= 0)`);
  }
  if (problems.length > 0) {
    throw new Error(`Invalid numeric config: ${problems.join(", ")}`);
  }
}
