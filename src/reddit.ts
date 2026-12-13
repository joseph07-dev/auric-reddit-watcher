import { chromium, type BrowserContext, type Page } from "playwright";
import { config } from "./config";
import { classifyRejection, rejectionPrefix } from "./redditLimits";

export interface RedditPost {
  id: string;
  subreddit: string;
  title: string;
  selftext: string;
  author: string;
  url: string;
  permalink: string;
  created_utc: number;
  stickied?: boolean;
}

function log(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Query string for the configured listing ("new", "hot", or "top?t=day").
function listingQuery(limit: number): string {
  const params = `limit=${limit}&raw_json=1`;
  return config.redditListing === "top" ? `${params}&t=${config.redditTopTime}` : params;
}

let context: BrowserContext | null = null;
let page: Page | null = null;
// Dedicated tab for session probes, kept off the page a human may be typing on.
let probePage: Page | null = null;

// Every Reddit request this process has issued — listings and session probes
// alike. Volume is what gets an IP blocked (≈350 requests in 25 minutes was
// enough), so it is counted and logged rather than guessed at.
let requestCount = 0;

export function redditRequestCount(): number {
  return requestCount;
}

// A persistent, headful Chrome. Reddit serves logged-out JSON requests a 302 to
// /login regardless of User-Agent, and flags headless Chrome outright, so the
// only durable way in is a real browser carrying a real logged-in session.
async function ensureBrowser(): Promise<Page> {
  if (page && !page.isClosed()) return page;

  context = await chromium.launchPersistentContext(config.browser.profileDir, {
    headless: config.browser.headless,
    viewport: { width: 1280, height: 900 },
    // Only override the UA if explicitly configured; otherwise Chrome's own
    // (genuine, self-consistent) User-Agent is used.
    ...(config.reddit.userAgent ? { userAgent: config.reddit.userAgent } : {}),
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
    ],
  });

  page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultNavigationTimeout(config.browser.navigationTimeoutMs);
  return page;
}

// Ground-truth login check. Probing the API beats looking for a named session
// cookie: Reddit has renamed those before, and a stale name would report
// "logged in" right up until every listing came back as a login page.
//
// Both front-ends are probed because they do not agree on which cookie they
// trust. A modern login (especially "continue with Google") issues `token_v2`
// on .reddit.com and never creates the legacy `session` cookie that
// old.reddit.com historically read — so a user can be fully logged in while
// old.reddit.com still answers as an anonymous Lurker. Probing only one of the
// two turns that into a permanent "not logged in" loop at startup.
//
// Runs in its own tab, not the visible one: this is polled while a human is
// typing into the login form, and navigating that page out from under them
// every few seconds would wipe what they had entered.
const PROBE_URLS = [
  "https://www.reddit.com/api/me.json",
  "https://old.reddit.com/api/me.json",
];

// Which endpoint confirmed the session — logged once so a future "it says
// logged in but every poll 404s" is answerable from the first lines of a log.
let sessionProbeUrl = "";

// One line per distinct probe outcome. Without this the check fails silently
// forever: a 403, an HTML body, or a differently-shaped JSON all look exactly
// the same ("not logged in") from the outside, and startup just burns its
// whole login window while the human watches a session that already works.
const probeDiagnosed = new Set<string>();
function diagnose(url: string, detail: string): void {
  const key = `${url}|${detail}`;
  if (probeDiagnosed.has(key)) return;
  probeDiagnosed.add(key);
  log(`Session probe ${url.replace("https://", "")} -> ${detail}`);
}

async function hasSession(): Promise<boolean> {
  if (!context) return false;
  for (const url of PROBE_URLS) {
    try {
      probePage = probePage && !probePage.isClosed() ? probePage : await context.newPage();
      requestCount++;
      const res = await probePage.goto(url, {
        waitUntil: "domcontentloaded",
        // Bounded so a slow or hung probe cannot stall startup or the wait loop.
        timeout: 15000,
      });
      if (!res) {
        diagnose(url, "no response object");
        continue;
      }
      if (!res.ok()) {
        diagnose(url, `HTTP ${res.status()}`);
        continue;
      }
      if (probePage.url().includes("/login")) {
        diagnose(url, `redirected to ${new URL(probePage.url()).pathname}`);
        continue;
      }
      const text = await res.text();
      let body: { data?: { name?: string } };
      try {
        body = JSON.parse(text) as { data?: { name?: string } };
      } catch {
        diagnose(url, `not JSON (content-type=${res.headers()["content-type"] ?? "none"}): ${text.slice(0, 160)}`);
        continue;
      }
      if (body?.data?.name) {
        sessionProbeUrl = url;
        return true;
      }
      diagnose(url, `no data.name — ${text.slice(0, 160)}`);
    } catch (err) {
      // A failed probe is not a verdict: try the next front-end.
      diagnose(url, `threw: ${(err as Error).message.slice(0, 120)}`);
    }
  }
  return false;
}

// Block startup until a human has logged in through the VNC session. Polling
// beats failing fast here: the container is expected to come up before anyone
// is around to log in, and the profile makes this a once-per-deployment step.
export async function ensureLoggedIn(): Promise<void> {
  const p = await ensureBrowser();

  if (await hasSession()) {
    log("Reddit session found in browser profile.");
    return;
  }

  await p.goto("https://old.reddit.com/login/", { waitUntil: "domcontentloaded" }).catch(() => {});
  log("=".repeat(72));
  log("NOT LOGGED IN TO REDDIT. The browser is waiting on the virtual display.");
  log("From your machine:  ssh -L 5900:127.0.0.1:5900 minty@<homelab>");
  log("Then point a VNC client at 127.0.0.1:5900 and log in to Reddit.");
  log(`Waiting up to ${config.browser.loginWaitSeconds}s for the login to complete...`);
  log("=".repeat(72));

  const deadline = Date.now() + config.browser.loginWaitSeconds * 1000;
  while (Date.now() < deadline) {
    // 15s rather than the original 5s. This loop was the single biggest
    // request source during setup (two URLs every few seconds for the whole
    // login window ≈ 168 requests), and a login probe is not something a human
    // needs sub-second feedback from — 15s is still instant to the eye.
    await sleep(15_000);
    if (await hasSession()) {
      log(
        `Reddit login detected via ${sessionProbeUrl.replace("https://", "")}. Continuing.`
      );
      return;
    }
  }
  throw new Error(
    `No Reddit session after ${config.browser.loginWaitSeconds}s. Log in over VNC and restart.`
  );
}

export async function closeBrowser(): Promise<void> {
  await context?.close().catch(() => {});
  context = null;
  page = null;
  probePage = null;
}

// What a non-JSON response actually said. A raw HTML dump starts with the same
// CSS variables on every Reddit error page, so the useful part — <title> and
// the visible text — has to be pulled out explicitly. This is what separates
// "rate limited" from "blocked" from "session expired" at a glance.
function describeHtml(text: string): string {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1]?.trim() ?? "";
  const visible = text
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `title=${JSON.stringify(title)} text=${JSON.stringify(visible.slice(0, 240))}`;
}

// old.reddit.com is tried first (historical behaviour, cheapest to parse), but
// Reddit has been serving 403 HTML to listing-JSON requests there while the
// same browser is provably logged in — /api/me.json answers 200 on the same
// origin. Falling back to www keeps the poll loop alive instead of failing all
// 35 subreddits on one dead front-end.
//
// Reddit's network-security block, and the softer rate-limit warnings that
// precede it, are classified in redditLimits.ts so they can be unit-tested
// without a browser. Both surface here as a prefixed error the scheduler
// turns into a full pause instead of 35 identical failures.
const LISTING_HOSTS = ["https://old.reddit.com", "https://www.reddit.com"];

export async function fetchNewPosts(subreddit: string, limit: number): Promise<RedditPost[]> {
  const p = await ensureBrowser();
  const path = `/r/${subreddit}/${config.redditListing}.json?${listingQuery(limit)}`;
  const attempts: string[] = [];

  for (const host of LISTING_HOSTS) {
    const url = `${host}${path}`;
    // goto itself throws on a hard HTTP failure (net::ERR_HTTP_RESPONSE_CODE_FAILURE
    // — Chrome treats some 4xx/5xx as a navigation failure rather than a
    // response). Without this catch the exception escapes the loop and the
    // www fallback never gets tried, which is exactly the case it exists for.
    let res: Awaited<ReturnType<Page["goto"]>>;
    try {
      requestCount++;
      res = await p.goto(url, { waitUntil: "domcontentloaded" });
    } catch (err) {
      attempts.push(`${host}: goto threw ${(err as Error).message.split("\n")[0]}`);
      continue;
    }
    if (!res) {
      attempts.push(`${host}: no response object`);
      continue;
    }

    // The failure that hid the original outage: Reddit answers a logged-out
    // request with a 302 to /login, which lands on a 200 HTML page. Checking the
    // status alone says "ok" and the HTML only fails later, at JSON.parse.
    const finalUrl = p.url();
    if (finalUrl.includes("/login")) {
      attempts.push(`${host}: redirected to /login (session expired)`);
      continue;
    }

    const text = await res.text();
    // Rate-limit warnings and the hard block both mean "stop now" — catching
    // the warning here is what keeps it from becoming the block.
    const rejection = classifyRejection(res.status(), text);
    if (rejection) {
      throw new Error(`${rejectionPrefix(rejection)}: ${host} ${describeHtml(text)}`);
    }
    const contentType = (res.headers()["content-type"] ?? "").toLowerCase();
    if (!res.ok() || !contentType.includes("json")) {
      attempts.push(`${host}: HTTP ${res.status()} ct=${contentType || "none"} ${describeHtml(text)}`);
      continue;
    }

    const data = JSON.parse(text) as {
      data: { children: Array<{ data: RedditPost }> };
    };

    return data.data.children
      .map((child) => child.data)
      .filter((post) => !post.stickied) // hot/top listings include pinned mod posts
      .sort((a, b) => a.created_utc - b.created_utc);
  }

  // While the block is active Chrome often cannot finish the navigation at all
  // (net::ERR_HTTP_RESPONSE_CODE_FAILURE), so the body — and with it the phrase
  // above — is unreadable. Both front-ends failing the same way is the same
  // signature. Calling it "blocked" here is the safe guess: the scheduler then
  // backs off instead of retrying harder, and any later success clears it.
  if (attempts.length > 0 && attempts.every((a) => a.includes("goto threw"))) {
    throw new Error(
      `REDDIT_BLOCKED: navigation failed on every front-end — ${attempts.join(" || ")}`
    );
  }

  throw new Error(`Failed to fetch r/${subreddit}: ${attempts.join(" || ")}`);
}
