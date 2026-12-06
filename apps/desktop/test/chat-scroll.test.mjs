import assert from "node:assert/strict";
import { test } from "node:test";
import { countChatArrivals, observeChatScroll } from "../src/chat-scroll.ts";

function fixture(t) {
  const viewport = new EventTarget();
  viewport.clientHeight = 400;
  viewport.scrollHeight = 1200;
  let top = 0;
  Object.defineProperty(viewport, "scrollTop", {
    get: () => top,
    set(value) { top = Math.max(0, Math.min(value, viewport.scrollHeight - viewport.clientHeight)); },
  });
  viewport.scrollTo = options => { viewport.scrollTop = options.top; };
  const content = {};
  let resize;
  const observed = new Set();
  const original = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe(el) { observed.add(el); }
    disconnect() { observed.clear(); }
  };
  t.after(() => {
    if (original) globalThis.ResizeObserver = original;
    else delete globalThis.ResizeObserver;
  });
  const changes = [];
  const tracker = observeChatScroll(viewport, content, value => changes.push(value));
  assert.deepEqual(observed, new Set([viewport, content]));
  t.after(tracker.disconnect);
  function userScroll(y) {
    viewport.scrollTop = y;
    viewport.dispatchEvent(new Event("scroll"));
  }
  return { viewport, changes, tracker, resize, userScroll };
}

test("follows content reflow, viewport resize and arrivals while hidden", t => {
  const { viewport, resize, changes } = fixture(t);
  assert.equal(viewport.scrollTop, 800);
  viewport.scrollHeight += 450;
  // An old scroll event arrives after decoding the image but before observation.
  viewport.dispatchEvent(new Event("scroll"));
  resize();
  assert.equal(viewport.scrollTop, 1250);
  viewport.clientHeight = 0;
  viewport.scrollHeight = 0;
  resize();
  viewport.clientHeight = 300;
  viewport.scrollHeight = 2100;
  resize();
  assert.equal(viewport.scrollTop, 1800);
  assert.deepEqual(changes, []);
});

test("small upward gestures pause following during a stream, and latest resumes it", t => {
  const { viewport, resize, changes, tracker, userScroll } = fixture(t);
  userScroll(775);
  viewport.scrollHeight += 150;
  resize();
  userScroll(750);
  assert.equal(viewport.scrollTop, 750);
  assert.deepEqual(changes, [false]);
  tracker.jumpToLatest();
  viewport.scrollHeight += 250;
  resize();
  assert.equal(viewport.scrollTop, 1200);
  userScroll(400);
  userScroll(1180);
  assert.deepEqual(changes, [false, true, false, true]);
});

test("new arrivals count appended visible posts across bursts, trims and repeated snapshots", () => {
  const post = id => ({ id, kind: "agent", text: "same text" });
  const a = post("a"), b = post("b"), c = post("c"), d = post("d");
  const activity = { id: "activity", kind: "activity" };
  const app = { ...activity, id: "app", appView: {} };
  assert.equal(countChatArrivals([a, b], [a, b, c, d]), 2);
  assert.equal(countChatArrivals([a, b], [b, c]), 1);
  assert.equal(countChatArrivals([b, c], [a, b, c]), 0);
  assert.equal(countChatArrivals([a, b], [{ ...a, text: "updated" }, b]), 0);
  assert.equal(countChatArrivals([a], [a, activity, app]), 1);
});
