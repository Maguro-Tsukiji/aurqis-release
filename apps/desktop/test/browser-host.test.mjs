import assert from "node:assert/strict";
import { test } from "node:test";
import { attachBrowser } from "../src/browser-host.ts";

function fixture(t) {
  const win = new EventTarget();
  const doc = new EventTarget();
  const messages = [];
  const mutations = new Set();
  const put = (name, value) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
  };
  let overlay = false;
  put("window", win);
  put("document", doc);
  put("ResizeObserver", class { observe() {} disconnect() {} });
  put("MutationObserver", class {
    constructor(fn) { this.fn = fn; }
    observe() { mutations.add(this.fn); }
    disconnect() { mutations.delete(this.fn); }
  });
  Object.assign(win, { AbortController, ResizeObserver, matchMedia: () => new EventTarget(), devicePixelRatio: 1,
    webkit: { messageHandlers: { probe: { postMessage(message) { messages.push(message); } } } },
  });
  Object.assign(doc, { defaultView: win, body: {}, hidden: false,
    querySelectorAll: () => overlay ? [{ getClientRects: () => [{}] }] : [],
  });
  function surface() {
    return Object.assign(new EventTarget(), {
      ownerDocument: doc, style: { removeProperty() {} }, width: 640,
      getBoundingClientRect() { return { x: 30, y: 20, width: this.width, height: 480 }; },
    });
  }
  return { win, messages, surface, overlay(value) { overlay = value; mutations.forEach(fn => fn()); } };
}

test("macOS tab and overlay changes retain live sessions, last positive bounds and address", t => {
  const f = fixture(t);
  const one = f.surface(), two = f.surface();
  const errors = [];
  const a = attachBrowser(one, "a", "https://one.test/", state => errors.push(state));
  const b = attachBrowser(two, "b", "https://two.test/", () => {});
  a.setVisible(true);
  one.width = 0; // React hide precedes layout effects.
  a.setVisible(false);
  b.setVisible(true);
  const [openA, hideA, openB] = f.messages;
  assert.equal(openA.type, "pane.open");
  assert.equal(hideA.type, "pane.resize");
  assert.equal(hideA.visible, false);
  assert.equal(hideA.width, 640);
  assert.equal(hideA.session, openA.session);
  assert.ok(openB.session > openA.session);
  f.overlay(true);
  assert.equal(f.messages.at(-1).session, openB.session);
  assert.equal(f.messages.at(-1).visible, false);
  f.overlay(false);
  assert.equal(f.messages.at(-1).visible, true);
  b.setVisible(false);
  one.width = 800;
  a.setVisible(true);
  assert.equal(f.messages.at(-1).width, 800);
  assert.equal(f.messages.at(-1).visible, true);
  assert.equal(f.messages.at(-1).session, openA.session);
  assert.deepEqual(f.messages.map(m => m.type).filter(type => type !== "pane.resize"), ["pane.open", "pane.open"]);
  a.navigate("https://one.test/changed");
  assert.equal(f.messages.at(-1).url, "https://one.test/changed");
  b.close();
  assert.equal(f.messages.at(-1).type, "pane.close");
  assert.equal(f.messages.at(-1).session, openB.session);
  f.win.dispatchEvent(new CustomEvent("pane.closed", { detail: { version: 1, session: openB.session } }));
  assert.deepEqual(errors, []);
  f.win.dispatchEvent(new CustomEvent("pane.error", { detail: { version: 1, session: openA.session, message: "fixture" } }));
  assert.equal(errors[0].message, "fixture");
  assert.equal(f.messages.at(-1).visible, false);
  a.close();
  a.close();
  assert.equal(f.messages.filter(m => m.type === "pane.close").length, 2);
});

test("titles belong to the live session and navigation, including background updates and redirects", t => {
  const f = fixture(t);
  const titles = [];
  const url = "https://one.test/";
  const tab = attachBrowser(f.surface(), "a", url, state => titles.push(state));
  tab.setVisible(true);
  const { session, navigation } = f.messages[0];
  assert.equal(navigation, 0);
  function emit(title, sequence, fields = {}) {
    const detail = { type: "pane.title", version: 1, session, navigation: sequence, title, ...fields };
    f.win.dispatchEvent(new CustomEvent("pane.title", { detail }));
  }
  emit("First", 0);
  tab.setVisible(false);
  emit("Background", 0);
  tab.navigate("https://two.test/");
  tab.navigate(url);
  assert.equal(f.messages.at(-1).navigation, 2);
  emit("Other tab", 2, { session: session + 1 });
  emit("Earlier visit", 0);
  emit("Different version", 2, { version: 2 });
  emit("Redirect destination", 2);
  emit("", 2);
  tab.close();
  emit("After close", 2);
  assert.deepEqual(titles.map(s => s.title), ["First", "Background", "Redirect destination", ""]);
  assert.ok(titles.every(s => s.requestedUrl === url));
});

test("Windows deferred subscription cannot reopen a removed or hidden tab", async t => {
  const f = fixture(t);
  const finish = [];
  const unlisten = [];
  let listenerId = 0;
  Object.assign(f.win, {
    __AURQIS_WINDOWS_UNDERLAY__: true,
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    __TAURI_INTERNALS__: {
      transformCallback() { return ++listenerId; },
      invoke(command, args) {
        if (command === "plugin:event|listen") return new Promise(resolve => finish.push(() => resolve(args.handler)));
        if (command === "plugin:event|unlisten") unlisten.push(args.eventId);
        if (command === "windows_underlay") f.messages.push(args.message);
        return Promise.resolve();
      },
    },
  });
  const stale = attachBrowser(f.surface(), "first", "https://stale.test/", () => {});
  stale.setVisible(true);
  stale.close();
  const next = attachBrowser(f.surface(), "second", "https://two.test/", () => {});
  next.setVisible(true);
  next.setVisible(false);
  next.navigate("https://two.test/latest");
  for (const done of finish) done();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.messages, []);
  assert.deepEqual(unlisten, [1]);
  next.setVisible(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.messages[0].tabId, "second");
  assert.equal(f.messages[0].url, "https://two.test/latest");
  next.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.messages.map(m => m.type), ["pane.open", "pane.close"]);
  assert.deepEqual(unlisten, [1, 2]);
});

test("a redirected page can refresh its committed URL without changing the tab history entry", t => {
  const f = fixture(t);
  const requested = "https://one.test/start", committed = "https://two.test/landing";
  const events = [];
  const tab = attachBrowser(f.surface(), "a", requested, state => events.push(state));
  tab.setVisible(true);
  const { session } = f.messages[0];
  const title = navigation => f.win.dispatchEvent(new CustomEvent("pane.title", {
    detail: { type: "pane.title", version: 1, session, navigation, url: committed, title: "Landing" },
  }));
  title(0);
  tab.navigate(committed, requested);
  assert.equal(f.messages.at(-1).url, committed);
  title(0); // A notification still queued by the preceding load.
  title(1);
  assert.deepEqual(events.map(e => [e.navigation, e.requestedUrl, e.url]), [
    [0, requested, committed], [1, requested, committed],
  ]);
  tab.close();
});

test("a Mac screenshot is scoped to the visible tab and rejected if navigation changes while encoding", async t => {
  const f = fixture(t);
  let request, finish;
  f.win.__underlayDocument = "document-1";
  f.win.webkit.messageHandlers.aurqisBrowserScreenshot = {
    postMessage(args) { request = args; return new Promise(resolve => { finish = resolve; }); },
  };
  const tab = attachBrowser(f.surface(), "a", "https://one.test/", () => {});
  await assert.rejects(tab.capture(), /unavailable/);
  tab.setVisible(true);
  const captured = tab.capture();
  assert.deepEqual(request, { session: f.messages[0].session, document: "document-1" });
  const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47]);
  finish(Buffer.from(bytes).toString("base64"));
  const file = await captured;
  assert.equal(file.type, "image/png");
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
  const stale = tab.capture();
  tab.navigate("https://two.test/");
  finish("iVBORw==");
  await assert.rejects(stale, /page changed/);
  tab.setVisible(false);
  await assert.rejects(tab.capture(), /unavailable/);
  tab.close();
});
