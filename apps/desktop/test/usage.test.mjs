import assert from "node:assert/strict";
import { test } from "node:test";
import { addUsage, cacheHitRate, groupUsage, usageFromEvent } from "../src/usage.ts";

test("input cache hits use non-cache, read and write tokens as the denominator", () => {
  const measured = usageFromEvent({ inputTokens: 30, outputTokens: 500, cacheReadTokens: 60, cacheCreateTokens: 10 });
  assert.deepEqual(measured, { in: 30, out: 500, cache: 70, measuredInput: { uncached: 30, read: 60, created: 10 } });
  assert.equal(cacheHitRate(measured), 0.6);
  assert.equal(cacheHitRate(usageFromEvent({ inputTokens: 0, cacheReadTokens: 30 })), 1);
  assert.equal(cacheHitRate(usageFromEvent({ inputTokens: 2, cacheReadTokens: 0 })), 0);
  assert.equal(cacheHitRate(usageFromEvent({ inputTokens: 0, cacheReadTokens: 0, outputTokens: 20 })), null);
});

test("legacy totals and unmeasured usage count toward cumulative tokens only", () => {
  const legacy = { in: 100, out: 10, cache: 60 };
  const omitted = usageFromEvent({ inputTokens: 90, outputTokens: 12 });
  const writesOnly = usageFromEvent({ inputTokens: 100, cacheCreateTokens: 33 });
  assert.equal(cacheHitRate(legacy), null);
  assert.equal(cacheHitRate(omitted), null);
  assert.equal(cacheHitRate(writesOnly), null);
  const first = usageFromEvent({ inputTokens: 30, cacheReadTokens: 70 });
  const usage = [omitted, first, writesOnly].reduce(addUsage, legacy);
  assert.deepEqual(usage, {
    in: 320, out: 22, cache: 163, measuredInput: { uncached: 30, read: 70, created: 0 },
  });
  assert.equal(cacheHitRate(JSON.parse(JSON.stringify(usage))), 0.7);
  assert.deepEqual(legacy, { in: 100, out: 10, cache: 60 });
});

test("grouping totals across chats and adapter instances weights the measured input", () => {
  const host = {
    "chat:a:base": usageFromEvent({ inputTokens: 10, cacheReadTokens: 90 }),
    "chat:b:inst": usageFromEvent({ inputTokens: 300, cacheReadTokens: 0, cacheCreateTokens: 100 }),
    "chat:c:inst": { in: 500, out: 0, cache: 600 },
    "chat:b:other": usageFromEvent({ inputTokens: 2, cacheReadTokens: 8 }),
  };
  const grouped = groupUsage(host, (id) => id === "inst" ? "base" : id);
  assert.equal(cacheHitRate(grouped.get("base")), 90 / 500);
  assert.equal(cacheHitRate(grouped.get("other")), 0.8);
  assert.equal(grouped.get("base").cache, 790);
  assert.equal(cacheHitRate(groupUsage(host, (id) => id).get("inst")), 0);
  assert.equal(groupUsage(undefined, (id) => id).size, 0);
});

test("invalid token fields do not contaminate future measurements", () => {
  assert.equal(usageFromEvent({}), null);
  for (const event of [
    { inputTokens: 1, cacheReadTokens: -4 }, { inputTokens: 1, cacheReadTokens: null },
    { inputTokens: NaN, cacheReadTokens: 9 }, { inputTokens: 1, cacheReadTokens: 3, cacheCreateTokens: "bad" },
  ]) assert.equal(cacheHitRate(usageFromEvent(event)), null);
});
