import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_BROWSER_URL, DEFAULT_RIGHT_TABS, browserTabIdOf, isBrowserRightTab, isBrowserUnderlayActive,
  makeBrowserRightTab, normalizeRightTab, reduceRightTabs, resolveActiveRightTab, restoreRightPane, sanitizeRightTabs,
} from "../src/right-tabs.ts";

const initial = { rightOpen: true, rightExpanded: false };
const apply = (ui, action) => reduceRightTabs(ui, action, true);
const navigate = (ui, id, url) => apply(ui, { type: "navigate", id, url });
const move = (ui, id, delta) => apply(ui, { type: "history", id, delta });
const title = (ui, id, url, text) => apply(ui, { type: "title", id, url, title: text });
const browser = (ui, id) => apply(ui, { type: "new-browser", id });
const page = (n) => `https://site.example/page/${n}`;

test("tab identifiers migrate the single browser and legacy files tab and deduplicate in order", () => {
  const raw = ["files", "browser", "info", "browser:second", "diff", "browser:default", "browser:second", "browser:", null, {}];
  const opened = sanitizeRightTabs(raw, true);
  assert.deepEqual(opened, ["diff", "browser:default", "info", "browser:second"]);
  assert.equal(resolveActiveRightTab(opened, "browser", true), "browser:default");
  assert.deepEqual(sanitizeRightTabs(raw, false), ["diff", "info"]);
  assert.equal(resolveActiveRightTab(["browser:second", "info"], "browser:second", false), "info");
  assert.deepEqual(sanitizeRightTabs(undefined, true), DEFAULT_RIGHT_TABS);
  assert.deepEqual(sanitizeRightTabs([], true), []);
  assert.equal(resolveActiveRightTab(DEFAULT_RIGHT_TABS, undefined, false), "diff");
  assert.equal(resolveActiveRightTab([], "files", true), null);
  assert.equal(normalizeRightTab("browser:  ", true), null);
  assert.equal(browserTabIdOf("browser"), "default");
  assert.equal(browserTabIdOf("info"), null);
  assert.ok(isBrowserRightTab(makeBrowserRightTab("one")));
});

test("restoring old and damaged records repairs URL, cursor and history and drops orphan records", () => {
  const restored = restoreRightPane({
    ...initial, rightTabs: ["browser", "browser:a", "browser:b", "browser:c", "browser:d"], activeRightTab: "browser",
    browserTabs: {
      a: { id: "wrong", url: "https://site.example", history: ["bad", "https://site.example", "https://site.example/", page(2)], historyIndex: 2 },
      b: { url: "javascript:alert(1)", history: [null, "file:///tmp", page(3)], historyIndex: 99 },
      c: { url: "http://localhost:5173/app", history: {} }, d: "broken", orphan: {},
    },
  }, true);
  assert.equal(restored.activeRightTab, "browser:default");
  assert.equal(restored.browserTabs.default.url, DEFAULT_BROWSER_URL);
  assert.deepEqual(restored.browserTabs.a, { id: "a", url: "https://site.example/", history: ["https://site.example/", page(2)], historyIndex: 0 });
  assert.equal(restored.browserTabs.b.url, page(3));
  assert.deepEqual(restored.browserTabs.c.history, ["http://localhost:5173/app"]);
  assert.deepEqual(restored.browserTabs.d.history, [DEFAULT_BROWSER_URL]);
  assert.equal(Object.hasOwn(restored.browserTabs, "orphan"), false);
  assert.deepEqual(restoreRightPane(JSON.parse(JSON.stringify(restored)), true), restored);
});

test("browser creation, navigation, history branching and fixed-tab activation are independent", () => {
  const base = browser(browser({ ...initial, rightOpen: false, rightTabs: ["diff"] }, "a"), "b");
  assert.equal(base.rightOpen, true);
  assert.deepEqual(base.rightTabs, ["diff", "browser:a", "browser:b"]);
  assert.equal(base.activeRightTab, "browser:b");
  let progress = navigate(navigate(base, "a", page(1)), "a", page(2));
  assert.strictEqual(navigate(progress, "a", page(2)), progress);
  assert.strictEqual(navigate(progress, "a", "file:///untrusted"), progress);
  progress = move(progress, "a", -1);
  assert.equal(progress.browserTabs.a.url, page(1));
  assert.equal(move(progress, "a", 1).browserTabs.a.url, page(2));
  progress = navigate(progress, "a", page(3));
  assert.deepEqual(progress.browserTabs.a.history, [DEFAULT_BROWSER_URL, page(1), page(3)]);
  assert.strictEqual(move(progress, "a", 1), progress);
  assert.strictEqual(progress.browserTabs.b, base.browserTabs.b);
  const fixed = apply(progress, { type: "open", tab: "diff" });
  assert.deepEqual(fixed.rightTabs, base.rightTabs);
  assert.equal(fixed.activeRightTab, "diff");
});

test("a title belongs to an open tab and its current URL, including background tabs on the same host", () => {
  const pair = navigate(navigate(browser(browser(initial, "a"), "b"), "a", page(1)), "b", page(1));
  const a = title(pair, "a", page(1), "  研究\n\t資料  ");
  const both = title(a, "b", page(1), "別のページ");
  assert.equal(both.activeRightTab, "browser:b");
  assert.equal(both.browserTabs.a.title, "研究 資料");
  assert.equal(both.browserTabs.b.title, "別のページ");
  assert.strictEqual(title(both, "a", page(1), "研究 資料"), both);
  assert.strictEqual(navigate(both, "a", page(1)), both);
  const moved = navigate(both, "a", page(2));
  assert.equal(moved.browserTabs.a.title, undefined);
  assert.strictEqual(moved.browserTabs.b, both.browserTabs.b);
  assert.strictEqual(title(moved, "a", page(1), "Late title"), moved);
  const back = move(title(moved, "a", page(2), "New page"), "a", -1);
  assert.equal(back.browserTabs.a.title, undefined);
  assert.strictEqual(title(back, "a", page(2), "Late after Back"), back);
  assert.equal(title(both, "a", page(1), "\n  ").browserTabs.a.title, undefined);
  const closed = apply(back, { type: "close", tab: "browser:a" });
  assert.strictEqual(title(closed, "a", page(1), "Late after close"), closed);
  assert.strictEqual(reduceRightTabs(both, { type: "title", id: "a", url: page(1), title: "Hidden host" }, false), both);
});

test("saved titles are single-line, Unicode bounded and restored only with a valid saved page address", () => {
  const saved = restoreRightPane({
    ...initial, rightTabs: ["browser:a", "browser:b", "browser:c", "browser:d"],
    browserTabs: {
      a: { url: page(1), title: " 表示\n" + "🍵".repeat(260), history: [page(1)] },
      b: { url: "file:///invalid", title: "Old page", history: [page(2)] },
      c: { title: "Unknown page" },
      d: { url: page(3), title: 91 },
    },
  }, true);
  assert.equal(saved.browserTabs.a.title, "表示 " + "🍵".repeat(253));
  assert.equal(saved.browserTabs.b.url, page(2));
  for (const id of ["b", "c", "d"]) assert.equal(saved.browserTabs[id].title, undefined);
  assert.deepEqual(restoreRightPane(JSON.parse(JSON.stringify(saved)), true), saved);
  assert.equal(title(saved, "a", page(1), "🎵".repeat(300)).browserTabs.a.title, "🎵".repeat(256));
});

test("restored and growing history retain at most 50 entries, including the selected URL", () => {
  const entries = Array.from({ length: 80 }, (_,i) => page(i));
  let ui = restoreRightPane({ ...initial, rightTabs: ["browser:a"], browserTabs: {
    a: { url: page(12), history: entries, historyIndex: 12 },
  } }, true);
  assert.equal(ui.browserTabs.a.history.length, 50);
  assert.equal(ui.browserTabs.a.history[ui.browserTabs.a.historyIndex], page(12));
  for (let i = 80; i < 150; i++) ui = navigate(ui, "a", page(i));
  assert.deepEqual(ui.browserTabs.a.history, Array.from({ length: 50 }, (_, i) => page(i + 100)));
  assert.equal(ui.browserTabs.a.historyIndex, 49);
});

test("closing tabs removes only their metadata; hiding or closing the last tab restores chat width", () => {
  const expanded = browser(browser({ ...initial, rightTabs: ["diff"], rightExpanded: true, rightW: 385 }, "a"), "b");
  const closed = apply(expanded, { type: "close", tab: "browser:b" });
  assert.equal(closed.activeRightTab, "browser:a");
  assert.deepEqual(Object.keys(closed.browserTabs), ["a"]);
  assert.strictEqual(navigate(closed, "b", page(3)), closed);
  assert.strictEqual(apply(closed, { type: "close-others", tab: "browser:b" }), closed);
  const only = apply(expanded, { type: "close-others", tab: "browser:b" });
  assert.deepEqual(Object.keys(only.browserTabs), ["b"]);
  assert.deepEqual(only.rightTabs, ["browser:b"]);
  assert.deepEqual(apply(expanded, { type: "close-others", tab: "diff" }).browserTabs, {});
  const none = apply(only, { type: "close", tab: "browser:b" });
  assert.equal(none.activeRightTab, null);
  assert.equal(none.rightExpanded, false);
  const hidden = apply(expanded, { type: "hide" });
  assert.equal(hidden.rightW, 385);
  assert.equal(hidden.rightExpanded, false);
  assert.equal(hidden.rightOpen, false);
  assert.deepEqual(hidden.browserTabs, expanded.browserTabs);
});

test("unsupported hosts hide and retain saved browser tabs without accepting browser actions", () => {
  const saved = navigate(browser({ ...initial, rightTabs: ["diff", "info"], rightExpanded: true }, "a"), "a", page(3));
  const unavailable = restoreRightPane(saved, false);
  assert.deepEqual(sanitizeRightTabs(unavailable.rightTabs, false), ["diff", "info"]);
  for (const action of [{type:"new-browser",id:"b"}, {type:"open",tab:"browser:a"}, {type:"navigate",id:"a",url:page(9)},
    {type:"close",tab:"browser:a"}, {type:"history",id:"a",delta:-1}]) {
    assert.strictEqual(reduceRightTabs(unavailable, action, false), unavailable);
  }
  const only = reduceRightTabs(unavailable, { type:"close-others", tab:"info" }, false);
  const hidden = reduceRightTabs(only, { type:"close", tab:"info" }, false);
  assert.deepEqual(sanitizeRightTabs(hidden.rightTabs, false), []);
  assert.equal(hidden.rightExpanded, false);
  const available = restoreRightPane(hidden, true);
  assert.deepEqual(available.rightTabs, ["browser:a"]);
  assert.equal(available.browserTabs.a.url, page(3));
});

test("isBrowserUnderlayActive is true only when right pane is open on an existing browser tab", () => {
  const withBrowser = browser({ ...initial, rightTabs: ["diff", "usage"] }, "a");
  assert.equal(isBrowserUnderlayActive(true, "browser:a", withBrowser.browserTabs, true), true);
  assert.equal(isBrowserUnderlayActive(true, "usage", withBrowser.browserTabs, true), false);
  assert.equal(isBrowserUnderlayActive(true, "diff", withBrowser.browserTabs, true), false);
  assert.equal(isBrowserUnderlayActive(true, null, withBrowser.browserTabs, true), false);
  assert.equal(isBrowserUnderlayActive(false, "browser:a", withBrowser.browserTabs, true), false);
  assert.equal(isBrowserUnderlayActive(true, "browser:missing", withBrowser.browserTabs, true), false);
  assert.equal(isBrowserUnderlayActive(true, "browser:a", withBrowser.browserTabs, false), false);
});

test("pinned tabs survive middle/bulk close, reorder and reopen preserve data and position", () => {
  let ui = apply(browser({...initial, rightTabs: ["info", "diff"]}, "a"), {type:"open",tab:"tasks"});
  ui = title(navigate(ui, "a", page(3)), "a", page(3), "保存したページ");
  ui = apply(ui, {type:"pin",tab:"info"});
  assert.strictEqual(apply(ui,{type:"close",tab:"info"}),ui);
  ui = apply(ui, {type:"reorder",tab:"browser:a",target:"diff"});
  assert.deepEqual(ui.rightTabs, ["info", "browser:a", "diff", "tasks"]);
  ui = apply(ui, {type:"close-left",tab:"tasks"});
  assert.deepEqual(ui.rightTabs, ["info","tasks"]);
  ui = apply(apply(ui,{type:"reopen"}),{type:"reopen"});
  assert.deepEqual(ui.rightTabs, ["info","browser:a","diff","tasks"]);
  assert.equal(ui.browserTabs.a.title,"保存したページ");
  ui = apply(ui,{type:"close-right",tab:"info"});
  ui = apply(apply(ui,{type:"pin",tab:"info"}),{type:"close",tab:"info"});
  assert.equal(ui.rightOpen,false);
  assert.equal(apply(ui,{type:"reopen"}).rightOpen,true);
});

test("file preview replacement is scoped by peer and root, and promoting retains the original tab", () => {
  const file=(ui,id,path,permanent=false,peerId=null)=>apply(ui,{type:"file",file:{id,path,root:"/work",peerId},permanent});
  let ui=file(initial,"first","docs/a.md");
  ui=file(ui,"second","src/b.ts");
  assert.deepEqual(Object.keys(ui.fileTabs),["second"]);
  ui=file(ui,"unused","src/b.ts",true);
  ui=file(ui,"other","src/b.ts",false,"peer-1");
  assert.deepEqual(Object.keys(ui.fileTabs),["second","other"]);
  assert.equal(ui.previewFileId,"other");
  ui=apply(ui,{type:"pin",tab:"file:other"});
  ui=file(ui,"third","docs/c.md");
  assert.deepEqual(ui.rightTabs.slice(-3),["file:second","file:other","file:third"]);
  const restored=restoreRightPane(ui,true);
  assert.equal(restored.fileTabs.other.peerId,"peer-1");
  assert.deepEqual(restored.pinnedRightTabs,["file:other"]);
  assert.equal(restored.previewFileId,"third");
});

test("launchers have independent lifetimes; result selection reuses their slots", () => {
  let ui=apply({ ...initial,rightTabs:["diff"] },{type:"open",tab:"newtab:n1"});
  ui=apply(ui,{type:"open",tab:"newtab:n2"});
  ui=apply(ui,{type:"open",tab:"newtab:n1"});
  ui=apply(ui,{type:"new-browser",id:"r",url:page(5)});
  assert.deepEqual(ui.rightTabs,["diff","browser:r","newtab:n2"]);
  assert.deepEqual(ui.browserTabs.r.history,[page(5)]);
  ui=apply(ui,{type:"open",tab:"newtab:n2"});
  assert.deepEqual(apply(ui,{type:"open",tab:"diff"}).rightTabs,ui.rightTabs);
  assert.deepEqual(apply(ui,{type:"open",tab:"diff",fromLauncher:true}).rightTabs,["diff","browser:r"]);
});

test("new tab search turns addresses and plain text into valid web destinations", async () => {
  const {webDestination}=await import("../src/new-tab-files.ts");
  assert.equal(webDestination("example.org/記事"),new URL("https://example.org/記事").href);
  assert.equal(webDestination("localhost:5173/log"),"http://localhost:5173/log");
  assert.equal(webDestination("LOCALHOST:5173/"),"http://localhost:5173/");
  assert.equal(webDestination("127.0.0.1:5173/log"),"http://127.0.0.1:5173/log");
  assert.equal(webDestination("[::1]:5173/log"),"http://[::1]:5173/log");
  assert.equal(new URL(webDestination("設計 メモ")).searchParams.get("q"),"設計 メモ");
  assert.equal(webDestination("data:text/html,test"),null);
});

test("right pane key chords distinguish Mac, other platforms, reverse cycling and text composition", async () => {
  const {rightShortcut}=await import("../src/right-shortcuts.ts");
  const key=(key,mods={},mac=true)=>rightShortcut({key,...mods},mac);
  for(const [button,shift,action] of [["T",false,"new"],["W",false,"close"],["T",true,"reopen"],["M",true,"expand"],["B",true,"toggle"],["p",false,"files"]]) {
    assert.equal(key(button,{metaKey:true,shiftKey:shift}),action);
    assert.equal(key(button,{ctrlKey:true,shiftKey:shift},false),action);
    assert.equal(key(button,{metaKey:true,shiftKey:shift,isComposing:true}),null);
  }
  assert.equal(key("Tab",{ctrlKey:true,shiftKey:true}),"previous");
  assert.equal(key("Tab",{ctrlKey:true}),"next");
  assert.equal(key("t",{ctrlKey:true}),null);
});

test("restore rejects broken source paths, deduplicates file targets and honors their pins", () => {
  const file=(id,path="docs/readme.md",root="/work",peerId="remote")=>({id,path,root,peerId});
  const mixed={...initial,rightTabs:["file:a","file:b","file:empty","file:relative","file:outside","file:absolute","file:git","file:win"],
    fileTabs:{a:file("a"),b:file("b"),empty:file("empty","x","/work",""),relative:file("relative","x","tmp"),
      outside:file("outside","../private"),absolute:file("absolute","/tmp/test"),git:file("git",".GiT/config"),win:file("win","src/a.ts","C:\\Work")},
    activeRightTab:"file:b",pinnedRightTabs:["file:b"],previewFileId:"a"};
  const state=restoreRightPane(mixed,true);
  assert.deepEqual(state.rightTabs,["file:a","file:win"]);
  assert.equal(state.activeRightTab,"file:a");
  assert.deepEqual(state.pinnedRightTabs,["file:a"]);
  assert.equal(state.previewFileId,null);
});

test("reopen restores preview behavior and normal file opens retire duplicate history records", () => {
  const open=(ui,id,path,permanent=false)=>apply(ui,{type:"file",file:{id,path,root:"/repo",peerId:null},permanent});
  let ui=open(initial,"one","one.ts");
  ui=apply(ui,{type:"close",tab:"file:one"});
  ui=open(ui,"two","two.ts");
  ui=apply(ui,{type:"reopen"});
  assert.equal(ui.previewFileId,"one");
  ui=open(ui,"three","three.ts");
  assert.ok(ui.fileTabs.two);
  assert.equal(ui.fileTabs.one,undefined);
  ui=apply(ui,{type:"close",tab:"file:two"});
  ui=open(ui,"new-id","two.ts",true);
  assert.equal(ui.closedRightTabs.some(entry=>entry.file?.path==="two.ts"),false);
  assert.strictEqual(apply(ui,{type:"reopen"}),ui);
});

test("launcher waits for file searches before interpreting an Enter as web navigation", async () => {
  const {newTabFileChoice}=await import("../src/new-tab-files.ts");
  const choose=newTabFileChoice;
  assert.deepEqual(choose("docs/private.md",true),{kind:"wait"});
  assert.deepEqual(choose("./docs/private.md",true,["docs/private.md"]),{kind:"file",path:"docs/private.md"});
  assert.deepEqual(choose("README.md",true,["docs/readme.md"]),{kind:"file",path:"docs/readme.md"});
  assert.deepEqual(choose("docs/private.md",true,[]),{kind:"keep"});
  assert.deepEqual(choose("docs/private.md",false),{kind:"keep"});
  assert.deepEqual(choose("README.md",true,[],true),{kind:"keep"});
  for (const text of ["https://example.org/alpha.ts","web query","localhost:5173/log","example.org/path.html"]) {
    assert.deepEqual(choose(text,true,[]),{kind:"other"});
  }
});
