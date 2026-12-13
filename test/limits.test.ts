import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BLOCK_PHRASE,
  classifyRejection,
  isRedditPausedMessage,
  jitteredDelay,
  rejectionPrefix,
} from "../src/redditLimits";

// The exact page Reddit served from this IP on 2026-12-09 once the polling
// burst tripped its network-security filter.
const BLOCK_PAGE = `<body class=theme-beta><div><style>.theme-light,:root{--rem360:22.5rem}
You've been blocked by network security. If you think you've been blocked by
mistake, file a ticket below and we'll look into it.</div>`;

test("the observed block page is classified as a block", () => {
  assert.equal(classifyRejection(403, BLOCK_PAGE), "block");
});

test("the block phrase is matched case-insensitively", () => {
  assert.equal(classifyRejection(403, `You've Been Blocked By Network Security`), "block");
  assert.equal(classifyRejection(200, BLOCK_PHRASE.toUpperCase()), "block");
});

test("HTTP 429 is a rate limit even with an empty body", () => {
  assert.equal(classifyRejection(429, ""), "ratelimit");
});

test("Reddit's softer warnings are caught before they become a block", () => {
  for (const phrase of ["Whoa there, partner", "You are doing that too much", "Slow down"]) {
    assert.equal(classifyRejection(403, phrase), "ratelimit", phrase);
  }
});

test("an ordinary error page is not mistaken for a rejection", () => {
  assert.equal(classifyRejection(404, "page not found"), null);
  assert.equal(classifyRejection(500, "internal server error"), null);
  // A listing that happens to mention rate limiting in a post body must not
  // pause the whole service.
  assert.equal(classifyRejection(200, '{"data":{"children":[]}}'), null);
});

test("both rejection shapes pause the scheduler", () => {
  assert.equal(isRedditPausedMessage("REDDIT_BLOCKED: https://old.reddit.com …"), true);
  assert.equal(isRedditPausedMessage("REDDIT_RATE_LIMITED: https://www.reddit.com …"), true);
  assert.equal(isRedditPausedMessage("Failed to fetch r/programming: 500"), false);
});

test("the error prefix matches the rejection kind", () => {
  assert.equal(rejectionPrefix("block"), "REDDIT_BLOCKED");
  assert.equal(rejectionPrefix("ratelimit"), "REDDIT_RATE_LIMITED");
});

test("jitter stays inside ±25% of the base delay", () => {
  const base = 20_000;
  for (let i = 0; i < 500; i++) {
    const value = jitteredDelay(base);
    assert.ok(value >= base * 0.75 && value <= base * 1.25, `out of range: ${value}`);
  }
});

test("jitter is actually random, not a constant", () => {
  const samples = new Set<number>();
  for (let i = 0; i < 100; i++) samples.add(jitteredDelay(20_000));
  assert.ok(samples.size > 10, `expected variety, got ${samples.size} distinct values`);
});

test("a zero or invalid base delay yields zero rather than NaN", () => {
  assert.equal(jitteredDelay(0), 0);
  assert.equal(jitteredDelay(-5), 0);
  assert.equal(jitteredDelay(Number.NaN), 0);
});

test("spread of 0 is exact, preserving the old all-at-once behaviour", () => {
  assert.equal(jitteredDelay(1_000, 0), 1_000);
});
