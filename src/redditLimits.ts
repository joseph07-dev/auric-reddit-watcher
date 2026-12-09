// Reddit's abuse responses, classified so the scheduler can react *before* a
// warning becomes a full IP block.
//
// Measured in the field on 2026-12-09: an unthrottled first pass — 35
// subreddits one second apart, plus a login probe every few seconds —
// escalated in under five minutes from 403 HTML, to Chrome navigation
// failures, to "You've been blocked by network security" on every endpoint
// including /api/me.json. Roughly 350 requests in 25 minutes. Each earlier
// stage is recoverable by going quiet; the last one costs hours.
//
// Kept in its own module with no imports so the rules can be unit-tested
// without a browser, a database, or a network.

export const BLOCK_PHRASE = "blocked by network security";

// Softer signals. These show up on pages that still answer 200/403 HTML, and
// they are the last chance to stop before the hard block.
const RATE_LIMIT_PHRASES = [
  "whoa there",
  "slow down",
  "rate limit",
  // Deliberately without the contraction: Reddit renders this as both
  // "you're doing that too much" and "you are doing that too much".
  "doing that too much",
  "too many requests",
];

export type Rejection = "block" | "ratelimit" | null;

export function classifyRejection(status: number, body: string): Rejection {
  const text = body.toLowerCase();
  if (text.includes(BLOCK_PHRASE)) return "block";
  if (status === 429) return "ratelimit";
  if (RATE_LIMIT_PHRASES.some((phrase) => text.includes(phrase))) return "ratelimit";
  return null;
}

// One predicate for "stop and back off", whichever shape the rejection took.
export function isRedditPausedMessage(message: string): boolean {
  return message.startsWith("REDDIT_BLOCKED") || message.startsWith("REDDIT_RATE_LIMITED");
}

export function rejectionPrefix(kind: NonNullable<Rejection>): string {
  return kind === "block" ? "REDDIT_BLOCKED" : "REDDIT_RATE_LIMITED";
}

// ±25% by default, so a pass never walks an exact, machine-regular cadence.
// A fixed 20.000s interval is a fingerprint; 15-25s is not.
export function jitteredDelay(baseMs: number, spread = 0.25): number {
  if (!Number.isFinite(baseMs) || baseMs <= 0) return 0;
  return Math.round(baseMs * (1 - spread + Math.random() * spread * 2));
}
