import assert from "node:assert/strict";
import { test } from "node:test";
import { createSenderKey, fromBase64Url, toBase64Url } from "../src/push.ts";

test("the sender key has the shape the desktop expects", async () => {
  const key = await createSenderKey();
  assert.equal(fromBase64Url(key.senderPrivate).length, 32);
  const point = fromBase64Url(key.senderPublic);
  assert.equal(point.length, 65);
  assert.equal(point[0], 4);
  assert.notEqual((await createSenderKey()).senderPrivate, key.senderPrivate);
});

test("base64url round-trips without padding or url-unsafe characters", () => {
  const bytes = Uint8Array.from({ length: 64 }, (_, i) => 255 - i);
  const text = toBase64Url(bytes);
  assert.match(text, /^[\w-]+$/);
  assert.deepEqual(fromBase64Url(text), bytes);
});
