import { test } from "node:test";
import assert from "node:assert/strict";
import { config, validateConfig, LISTINGS, TOP_TIMES, validated, modelList } from "../src/config";

// Put an env var back exactly as it was, including "was it set at all?".
function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

// --- URL interpolation guard ---
// REDDIT_LISTING / REDDIT_TOP_TIME are pasted straight into the request URL,
// so an out-of-range value used to become a silently broken endpoint.

test("validated accepts a listed value", () => {
  assert.equal(validated("REDDIT_LISTING", "hot", LISTINGS), "hot");
});

test("validated rejects an unlisted value and names the variable", () => {
  assert.throws(
    () => validated("REDDIT_LISTING", "rising", LISTINGS),
    /Invalid REDDIT_LISTING="rising".*new, hot, top/
  );
});

test("validated rejects an empty value", () => {
  assert.throws(() => validated("REDDIT_TOP_TIME", "", TOP_TIMES), /Invalid REDDIT_TOP_TIME/);
});

test("listing and top-time constants stay in sync with Reddit's API", () => {
  assert.deepEqual([...LISTINGS], ["new", "hot", "top"]);
  assert.deepEqual([...TOP_TIMES], ["hour", "day", "week", "month", "year", "all"]);
});

// --- shipped config file ---

test("config/subreddits.json parses into the expected shape", () => {
  assert.ok(config.subreddits.length > 0, "no subreddits configured");
  for (const { name, intervalHours } of config.subreddits) {
    assert.ok(name.length > 0, "empty subreddit name");
    assert.ok(intervalHours > 0, `r/${name} has non-positive intervalHours`);
  }
});

test("default listing values are valid", () => {
  assert.ok(LISTINGS.includes(config.redditListing));
  assert.ok((TOP_TIMES as readonly string[]).includes(config.redditTopTime));
});

// --- classifier failover list ---

test("CLASSIFIER_MODELS splits on commas and trims", () => {
  const prev = { multi: process.env.CLASSIFIER_MODELS, single: process.env.CLASSIFIER_MODEL };
  process.env.CLASSIFIER_MODELS = " alpha , beta ,,gamma ";
  delete process.env.CLASSIFIER_MODEL;
  try {
    assert.deepEqual(modelList(), ["alpha", "beta", "gamma"]);
  } finally {
    restore("CLASSIFIER_MODELS", prev.multi);
    restore("CLASSIFIER_MODEL", prev.single);
  }
});

test("legacy CLASSIFIER_MODEL is pinned ahead of the list", () => {
  const prev = { multi: process.env.CLASSIFIER_MODELS, single: process.env.CLASSIFIER_MODEL };
  process.env.CLASSIFIER_MODELS = "beta,gamma";
  process.env.CLASSIFIER_MODEL = "alpha";
  try {
    assert.deepEqual(modelList(), ["alpha", "beta", "gamma"]);
  } finally {
    restore("CLASSIFIER_MODELS", prev.multi);
    restore("CLASSIFIER_MODEL", prev.single);
  }
});

test("duplicates collapse so a model is never retried twice", () => {
  const prev = { multi: process.env.CLASSIFIER_MODELS, single: process.env.CLASSIFIER_MODEL };
  process.env.CLASSIFIER_MODELS = "alpha,beta,alpha";
  delete process.env.CLASSIFIER_MODEL;
  try {
    assert.deepEqual(modelList(), ["alpha", "beta"]);
  } finally {
    restore("CLASSIFIER_MODELS", prev.multi);
    restore("CLASSIFIER_MODEL", prev.single);
  }
});

test("empty config yields an empty list (llm-gateway mode)", () => {
  const prev = { multi: process.env.CLASSIFIER_MODELS, single: process.env.CLASSIFIER_MODEL };
  delete process.env.CLASSIFIER_MODELS;
  delete process.env.CLASSIFIER_MODEL;
  try {
    assert.deepEqual(modelList(), []);
  } finally {
    restore("CLASSIFIER_MODELS", prev.multi);
    restore("CLASSIFIER_MODEL", prev.single);
  }
});

// --- startup validation ---

test("validateConfig passes with the required env vars present", () => {
  const prev = { DATABASE_URL: process.env.DATABASE_URL, DISCORD_WEBHOOK_URL: process.env.DISCORD_WEBHOOK_URL };
  process.env.DATABASE_URL = "postgres://user:pass@example/db";
  process.env.DISCORD_WEBHOOK_URL = "https://discord.example/api/webhooks/1/token";
  try {
    assert.doesNotThrow(() => validateConfig());
  } finally {
    if (prev.DATABASE_URL === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prev.DATABASE_URL;
    if (prev.DISCORD_WEBHOOK_URL === undefined) delete process.env.DISCORD_WEBHOOK_URL;
    else process.env.DISCORD_WEBHOOK_URL = prev.DISCORD_WEBHOOK_URL;
  }
});

test("validateConfig reports every missing var at once", () => {
  const prev = { DATABASE_URL: process.env.DATABASE_URL, DISCORD_WEBHOOK_URL: process.env.DISCORD_WEBHOOK_URL };
  delete process.env.DATABASE_URL;
  delete process.env.DISCORD_WEBHOOK_URL;
  try {
    assert.throws(
      () => validateConfig(),
      (err: Error) =>
        err.message.includes("DATABASE_URL") &&
        err.message.includes("DISCORD_WEBHOOK_URL") &&
        err.message.includes(".env.example")
    );
  } finally {
    if (prev.DATABASE_URL !== undefined) process.env.DATABASE_URL = prev.DATABASE_URL;
    if (prev.DISCORD_WEBHOOK_URL !== undefined) process.env.DISCORD_WEBHOOK_URL = prev.DISCORD_WEBHOOK_URL;
  }
});

test("validateConfig treats a blank value as missing", () => {
  const prev = { DATABASE_URL: process.env.DATABASE_URL, DISCORD_WEBHOOK_URL: process.env.DISCORD_WEBHOOK_URL };
  process.env.DATABASE_URL = "   ";
  process.env.DISCORD_WEBHOOK_URL = "https://discord.example/api/webhooks/1/token";
  try {
    assert.throws(() => validateConfig(), /DATABASE_URL/);
  } finally {
    if (prev.DATABASE_URL === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prev.DATABASE_URL;
    if (prev.DISCORD_WEBHOOK_URL !== undefined) process.env.DISCORD_WEBHOOK_URL = prev.DISCORD_WEBHOOK_URL;
  }
});
