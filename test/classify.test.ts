import { test } from "node:test";
import assert from "node:assert/strict";
import { extractJsonObject } from "../src/classify";

// These guard the parsing that decides whether a lead is ever created. Before
// this was extracted, the only way to catch a regression was a live run.

test("plain JSON object", () => {
  assert.deepEqual(extractJsonObject('{"worthy": true, "reason": "fits"}'), {
    worthy: true,
    reason: "fits",
  });
});

test("verdict buried in prose", () => {
  const text =
    "Looking at this post, I think it is relevant.\n" +
    'Here is my verdict: {"worthy": false, "reason": "off topic"}\n' +
    "Hope that helps.";
  assert.deepEqual(extractJsonObject(text), { worthy: false, reason: "off topic" });
});

test("stray leading brace does not swallow the verdict", () => {
  // The old greedy /\{[\s\S]*\}/ spanned first-brace-to-last and captured
  // unparsable garbage here.
  const text = 'The model thinks {maybe} then answers {"worthy": true, "reason": "ok"}';
  assert.deepEqual(extractJsonObject(text), { worthy: true, reason: "ok" });
});

test("nested braces are handled", () => {
  const text = '{"worthy": true, "reason": "uses a {nested} brace"}';
  assert.deepEqual(extractJsonObject(text), { worthy: true, reason: "uses a {nested} brace" });
});

test("escaped quotes inside the reason", () => {
  const text = '{"worthy": false, "reason": "says \\"no\\" clearly"}';
  const result = extractJsonObject(text);
  assert.equal(result.worthy, false);
  assert.match(result.reason, /says "no" clearly/);
});

test("keeps the last parsable object, not the first", () => {
  const text =
    '{"worthy": false, "reason": "draft"} trailing prose ' +
    '{"worthy": true, "reason": "final"}';
  assert.deepEqual(extractJsonObject(text), { worthy: true, reason: "final" });
});

test("missing reason defaults rather than throwing", () => {
  const result = extractJsonObject('{"worthy": true}');
  assert.equal(result.worthy, true);
  assert.equal(result.reason, "(no reason given)");
});

test("throws when nothing parses", () => {
  assert.throws(() => extractJsonObject("no json here at all"), /no parsable verdict/);
});

test("throws on truncated JSON", () => {
  assert.throws(() => extractJsonObject('{"worthy": true, "reason": "cut off he'), /no parsable verdict/);
});

test("ignores a boolean that is not under worthy", () => {
  assert.throws(() => extractJsonObject('{"ok": true}'), /no parsable verdict/);
});
