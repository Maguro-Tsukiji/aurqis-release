import assert from "node:assert/strict";
import test from "node:test";
import { onNextFrame } from "../src/next-frame.ts";

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

test("the callback runs once, with or without animation frames", async () => {
  let frames = [];
  globalThis.requestAnimationFrame = (cb) => frames.push(cb);
  globalThis.cancelAnimationFrame = (id) => { frames[id - 1] = null; };
  let calls = 0;

  onNextFrame(() => { calls += 1; }, 10);
  frames[0]();
  await wait(30);
  assert.equal(calls, 1, "visible window: the frame wins and the timer is dropped");

  frames = [];
  onNextFrame(() => { calls += 1; }, 10);
  await wait(30);
  assert.equal(calls, 2, "hidden window: the timer runs it");
  assert.equal(frames[0], null);

  onNextFrame(() => { calls += 1; }, 10)();
  await wait(30);
  assert.equal(calls, 2, "cancelled");
});
