# Auric Reddit Watcher — Audit & Remediation Report

**Branch:** `tier1-safety-nets` · **Commits:** `b530b93`, `7b6cce1` · **Tests:** 34/34 passing
**Audit scope:** full source review of the fork (`NoiceHax/auric-reddit-watcher`), then live bring-up on a fresh Windows host with real credentials.

---

## Executive summary

The watcher did not fail for one reason. It failed for **three independent reasons**, each of which
would have stopped lead generation on its own — and **none of which preflight would have caught**.

| # | Failure | Severity | Status |
|---|---|---|---|
| 1 | Classifier models retired by Groq — every post would 404 while preflight said `PASS` | 🔴 Fatal | ✅ Fixed |
| 2 | Login probe blind to a valid session and failing silently | 🔴 Fatal | ✅ Fixed |
| 3 | Poll loop bursts Reddit hard enough to trigger a **network-security IP block** | 🔴 Fatal | ✅ Fixed |
| 4 | Founding config rot: dead Discord webhook, stale Windows messaging, deprecated `pg` SSL modes | 🟠 High | ✅ Fixed / documented |
| 5 | **JSON endpoints now refused across every IP tested** (§8) | 🔴 Blocking | ⚠️ **Not a code fix** |

The most important finding is **#3**, because it is almost certainly the actual production outage:
a self-inflicted block that the original code responded to by **requesting harder**.

> **⚠️ Update (13 Dec):** four days of follow-up testing disproved the "IP ban" framing of #3.
> HTML loads normally on three separate IPs while every JSON endpoint returns 403 — so changing
> the IP cannot fix it, and neither can waiting. See **§8**. Item #5 is now the sole blocker to
> any lead being produced, and it is **not solvable in code**.

---

## 1. The root cause of the outage

### What happened, measured live

Bringing the watcher up on a new host, the first poll pass produced this escalation in under
five minutes:

```
20:35:45  /api/me.json            → 200 JSON      (IP was clean)
20:35:45  35 subreddits, 1s apart → 403 text/html  (every one)
20:37     35 more on restart      → net::ERR_HTTP_RESPONSE_CODE_FAILURE
20:39:52  /api/me.json            → now failing too
20:40:04  both front-ends         → "You've been blocked by network security."
```

Confirmed **not browser-specific**: a plain anonymous `Invoke-WebRequest` from the same IP got
`www.reddit.com` → `403` and `old.reddit.com` → `200` HTML.

### The numbers behind it

| Source | Requests |
|---|---|
| Login probe — 2 URLs every 5s for ~14 min | ~168 |
| Priming pass — 35 subs, 1s apart | 35 |
| ×3 restarts (each re-fires a full pass) | ~105 |
| Session re-probes after restarts | ~40 |
| **Total in ~25 minutes** | **≈350** |

### Why this is the likely production killer

Every subreddit's `nextDueAt` starts at `0`, so **the first pass fires all 35 at once**, and **every
restart re-bursts the whole list**. In Docker with a `restart` policy, a crash loop means a
continuous stream of 35-request bursts.

The original error handling made it worse:

```
fail 35 times → one alert → wait 5 minutes → fail 35 more → …
```

A block only lifts with **silence**. The code's response was the opposite of silence. And because
every request returned HTML while the process stayed alive, the container looked *healthy* the whole
time — a **silent, self-inflicted outage indistinguishable from "Reddit is down."**

---

## 2. Classifier models were dead (would have failed silently)

`.env` shipped with:

```
CLASSIFIER_MODELS=llama-3.3-70b-versatile,llama-3.1-8b-instant
```

Both were **retired by Groq**. Every classification request would have returned `404`/`model_not_found`
while preflight reported `PASS llm-gateway HTTP 200` — because **preflight only checks endpoint
reachability, never whether the model still exists.**

Replaced with three models benchmarked against the real `classify_post` prompt:

| Model | Accuracy | Latency |
|---|---|---|
| `openai/gpt-oss-120b` | 2/2 | ~500–830 ms |
| `openai/gpt-oss-20b` | 2/2 | ~500–830 ms |
| `qwen/qwen3.8-27b` | correct (1 transient retry) | — |

`.env.example` now carries a warning that model IDs are **endpoint-specific** and must be re-verified
against `/models` after any gateway change.

**Recommendation:** add a model-existence probe to preflight. Reachability is not existence.

---

## 3. The login probe was blind — and silent

`hasSession()` probed **only** `old.reddit.com/api/me.json` and returned `false` on any exception
with no logging whatsoever.

Live effect: the user was **visibly logged in** (`token_v2` present, username shown on old.reddit),
yet the tool printed:

```
NOT LOGGED IN TO REDDIT. The browser is waiting on the virtual display.
From your machine:  ssh -L 5900:127.0.0.1:5900 minty@<homelab>
```

and burned the entire 15-minute login window.

Two bugs in one message:
- **Blind** — one front-end only, while Reddit serves sessions inconsistently across `www`/`old`.
- **Stale** — the `minty@<homelab>` VNC instructions are the *upstream Linux* deployment's. On
  Windows there is no Xvfb, no x11vnc, no SSH tunnel; the browser has a real display.

It also **failed silently**: a `page.goto` exception produced `false` with no status, no title, no
body — so there was no way to distinguish "session expired" from "network down" from "blocked."

**Fixed:** probes both front-ends, logs which one answered, and reports `status` / `<title>` /
visible body text for every distinct outcome. Login probe slowed 5s → **15s** (it alone accounted
for ~168 requests during setup).

---

## 4. What was fixed

### `b530b93` — failure-path safety nets (Tier 1)

| Fix | Why it mattered |
|---|---|
| `src/preflight.ts` — startup probes for Postgres / Discord / gateway | Fail fast with a named cause instead of a stack trace |
| Dead-man's-switch + rate-limited Discord alerts | A healthy-looking process that never succeeds now says so |
| 5-minute retry on transient errors | One blip no longer costs a full 6–12h interval |
| `pool.on("error")` | An idle-connection error previously killed the process unhandled |
| Lazy config/pool init | Config errors surface as messages, not import-time crashes |
| Listing/top-time validation | Bad `REDDIT_LISTING`/`REDDIT_TOP_TIME` was accepted silently |
| `npm ci` + lockfile | Reproducible installs; `npm install` could drift the tree |
| VNC password warning | Default/blank password was accepted without complaint |
| `DB_SSL_REJECT_UNAUTHORIZED` opt-in | SSL verification disabled by default |
| GitHub Actions CI | The above stops regressing silently |

### `7b6cce1` — the anti-block work

| Fix | Effect |
|---|---|
| `SUBREDDIT_SPACING_SECONDS=20` **±25% jitter** | 35 requests over ~12 min instead of 35 s; no machine-regular cadence |
| `STARTUP_SPREAD_MINUTES=20` | Restarts no longer re-burst the whole list — *the thing that punished us* |
| Rejection detection (`src/redditLimits.ts`) | Catches `429`, *"whoa there"*, *"slow down"*, *"doing that too much"* — **before** they become a block |
| Block detection → **stop the entire pass** | No more 35 identical failures against a rejecting IP |
| Exponential backoff 10 → 20 → 40 → … → **6 h** | Silence, which is what actually clears a block |
| **One** alert per rejection | Not a flood; resets on first success |
| `www.reddit.com` fallback for listings | `old` serves 403 HTML even with a valid session |
| `goto` failures caught | Chrome's `ERR_HTTP_RESPONSE_CODE_FAILURE` no longer skips the fallback |
| `describeHtml()` diagnostics | Extracts `<title>` + visible text — *this is how the block was identified* |
| Running request counter in logs | "Are we making too many requests?" answerable at a glance |
| `validateConfig` allows `STARTUP_SPREAD_MINUTES=0` | Previously the documented "disable" value was rejected |

Detection rules live in `src/redditLimits.ts` with **zero imports**, so they are unit-tested without
a browser, database, or network. Test count went **23 → 34**.

---

## 5. Deliberately deferred (Tier 2)

These are real but **data-loss only**, and each needs evidence before changing write order:

| Issue | Risk | Deferred because |
|---|---|---|
| `markSeen` runs before classification | Post seen → crash → post never revisited | Needs a failure trace to confirm |
| `notifyLead` before `upsertLead` | Lead announced → crash → no DB row | Needs a failure trace to confirm |
| Browser `SingletonLock` recovery | Stale lock bricks startup until timeout | Not yet observed on this host |

**Recommendation:** instrument first, then fix. Changing write order blind risks swapping one loss
mode for another.

---

## 6. Environment findings worth acting on

1. **`minty@<homelab>` VNC message is stale on Windows.** No Xvfb/x11vnc exists there. The
   Windows path is a real interactive Chrome window — which worked, and is why the session
   persisted cleanly across restarts.
2. **Closing the browser window bricks startup** until the login timeout expires. Documented, but a
   clearer message would save the next operator an hour.
3. **`pg` SSL deprecation warning.** `sslmode=require` becomes an alias for `verify-full` in
   `pg` v9, with *weaker* semantics. Fix now: use `sslmode=verify-full` explicitly in `DATABASE_URL`.
4. **Preflight checks reachability, not validity** — this hid the dead model IDs (§2). Same class of
   bug will hide the next one.

---

## 7. Recommendations for production

1. **Deploy `tier1-safety-nets`, not `main`.** `main` at `9047fe6` has none of the above.
2. **Re-verify `CLASSIFIER_MODELS` against `/models` on every deploy.** IDs rot silently.
3. **Add model existence to preflight.** Reachability ≠ existence.
4. **Do not raise `SUBREDDIT_SPACING_SECONDS` or set `STARTUP_SPREAD_MINUTES=0`.** The burst
   behaviour is what caused the block.
5. **Treat a `REDDIT_BLOCKED`/`REDDIT_RATE_LIMITED` log line as "stop," not "retry."** The backoff
   is the fix; restarting through it re-triggers the block.
6. **Fix `DATABASE_URL` to `sslmode=verify-full`** before `pg` v9.
7. **Address Tier 2 with instrumentation first** (§5).
8. **Expect the first pass to take 12–20 minutes.** That is the anti-burst spacing working, not a
   hang.

---

## 8. Post-audit finding: this is not an IP ban (10–13 Dec 2026)

The report above treated the block as an IP-level ban. **Four days of follow-up testing
disproved that**, and the correction matters strategically.

### Evidence

| Date | Public IP | HTML pages | JSON endpoints |
|---|---|---|---|
| 10 Dec | `152.57.177.170` | — | ❌ 403 |
| 11 Dec | `103.102.86.3` | ✅ **200** | ❌ 403 |
| 13 Dec | `49.205.117.133` | ✅ **200** | ❌ 403 |

Three distinct IPs (plus the original, unrecorded). On every one:

```
GET old.reddit.com/r/programming/        → 200 text/html   (339,617 bytes)
GET www.reddit.com/                      → 200 text/html   (8,397 bytes)
GET www.reddit.com/r/programming/new.json→ 403 text/html   (189,908 bytes)
GET www.reddit.com/api/me.json           → 403   (real Chrome, valid session)
```

**Reddit serves HTML happily and refuses JSON — on every IP, logged in or not.**

### The headers rule out the usual explanations

```
HTTP 403
Retry-After: 0              ← not a cooldown; it says "retry now"
(no x-ratelimit-*)          ← not rate limiting
(no WWW-Authenticate)       ← not an OAuth challenge
Content-Length: 189908      ← the full network-security block page
server-timing: p=HYD,cs=MISS ← Reddit's Hyderabad edge, cache miss
```

### What this rules out

| Hypothesis | Verdict |
|---|---|
| Single-IP cooldown that expires with time | ❌ **4 days**, no change |
| Ban follows the account | ❌ Anonymous requests fail identically |
| Ban follows the IP | ❌ **Failed on 3 separate IPs** |
| Ban follows the browser/session | ❌ Real Chrome with a valid session also 403 |
| **JSON/API paths refused to non-approved clients regardless of IP** | ✅ **Consistent with all observations** |

### Why this matters

**Changing the IP cannot fix this** — demonstrated three times over. Router reboots, mobile
hotspots and VPNs address a problem that does not exist here. Waiting does not clear it either:
it is not a timer.

The practical options reduce to two:

1. **A support ticket** stating the *correct* facts (HTML 200 / JSON 403 across multiple IPs) —
   a ticket claiming "our IP was banned" would be dismissed as inaccurate.
2. **OAuth via the official API**, which is itself closing.

### Strategic context: Reddit is shutting the door

Per Reddit's `r/redditdev` admin posts (5 Aug and 30 Sep 2026), as reported by multiple
independent sources:

| Date | Event |
|---|---|
| **31 Oct 2026** | New public API requests **no longer accepted** — *window closed* |
| **13 Nov 2026** | **RSS feeds discontinued** — the obvious fallback, also gone |
| **12 Jan 2027** | Access removal begins for apps that have not registered on the Developer Platform |
| **Mar 2027** | **All remaining public Data API access ends** |

Two deadlines are actionable for the founder:

- **12 Jan 2027 — 33 days from the audit date.** If *any* Reddit API app already exists, it must
  be registered on the Developer Platform or access is withdrawn.
- **Mar 2027.** Any plan built on the official API needs an explicit expiry date attached.

**Net effect:** the sanctioned routes (API, RSS) are closing, the unsanctioned route (browser
scraping of `*.json`) is now refused, and the hardened scraper in `7b6cce1` — which detects
rejections, stops the pass, and backs off — is the only self-serve option still standing. That is
not a temporary state; it is the shape of the problem going forward.

---

## Appendix — evidence log (UTC)

```
20:35:45  /api/me.json → 200 JSON                 IP clean
20:35:45  35 subs @1s → 403 text/html (all)       first listing burst
20:37:21  restart → 403 on every sub              second burst
20:37:44  ERR_HTTP_RESPONSE_CODE_FAILURE          Chrome hard-fails navigation
20:39:52  /api/me.json → failing                  escalation reached session probe
20:40:04  "You've been blocked by network security" both front-ends
20:40:04  anonymous Invoke-WebRequest → 403        IP-wide, not browser
02:36–07:08  6 sparse single probes → 6 × 403     block persists ~4.5h+
```

**Total deliberate probe requests across the whole block: 6.** Watcher traffic: zero after 02:40.

### Extended log — 10–13 Dec 2026 (post-audit)

```
Dec 10 12:11  new.json → 403      IP 152.57.177.170
Dec 11 09:27  new.json → 403      IP 103.102.86.3   (IP changed, same result)
Dec 11 09:27  api/me.json → 403   real Chrome + valid session, both front-ends
Dec 11 09:28  HTML pages  → 200   old + www load normally
Dec 11 09:28  403 headers: Retry-After: 0, no x-ratelimit-*, no WWW-Authenticate
Dec 13 12:01  new.json → 403      IP 49.205.117.133  (third IP, same result)
```

**Result: three distinct IPs, four days, identical refusal on JSON only.**
See §8 — this disproves the IP-ban theory the original report assumed.

---

*Report generated during live bring-up on Windows, extended with four days of follow-up
diagnosis (§8). All claims are drawn from observed logs, not static analysis alone.*
