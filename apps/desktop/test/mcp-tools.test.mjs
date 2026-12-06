import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applySessionModelPatches,
  defaultProjectNameFromFolder,
  planCreateThread,
  planSetThreadModel,
  selectMcpUrls,
  validatePostMessageText,
} from "../src/mcp-tools.ts";
import { setLang, t } from "../src/i18n.ts";

const MODELS_BY_ADAPTER = {
  "claude-code": [
    { id: "claude-sonnet-4-6", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: true },
    { id: "claude-opus-4-6", efforts: ["medium", "high", "max"], defaultEffort: "high" },
    { id: "claude-haiku-4-5", efforts: [], defaultEffort: undefined },
  ],
  codex: [
    { id: "gpt-5.4", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium", isDefault: true },
    { id: "gpt-5.4-mini", efforts: ["low", "medium"], defaultEffort: "low" },
  ],
  "antigravity": [],
};

const adapterOf = (id) => (id.startsWith("codex") ? "codex" : id.startsWith("antigravity") ? "antigravity" : "claude-code");
const modelsFor = (id) => MODELS_BY_ADAPTER[adapterOf(id)] ?? [];

test("defaultProjectNameFromFolder handles Unix and Windows separators", () => {
  assert.equal(defaultProjectNameFromFolder("/Users/dev/repos/AURQIS2/"), "AURQIS2");
  assert.equal(defaultProjectNameFromFolder("C:\\Users\\dev\\repos\\AURQIS2\\"), "AURQIS2");
  assert.equal(defaultProjectNameFromFolder("D:\\workspace\\my-app"), "my-app");
  assert.equal(defaultProjectNameFromFolder("/"), "/");
});

test("planCreateThread validates participants, standaloneOnly, duplicate DMs, and responder", () => {
  const projects = [
    { id: "p1", name: "Active", folder: "/tmp/active", archived: false },
    { id: "p2", name: "Archived", folder: "/tmp/archived", archived: true },
  ];
  const agents = [
    { id: "codex" },
    { id: "antigravity" },
    { id: "muse" },
  ];
  const existingChats = [
    {
      id: "c-dm-codex",
      title: "Codex とのチャット",
      projectId: null,
      dmAgent: "codex",
      responder: "codex",
      sessions: {},
    },
  ];
  const baseOpts = {
    projects,
    chats: existingChats,
    agents,
    agentOff: {},
    isStandaloneOnly: (id) => id === "antigravity",
    getAgentName: (id) => id,
  };

  assert.throws(
    () => planCreateThread({ ...baseOpts, args: { projectId: "p2" } }),
    /project not found/,
  );
  assert.throws(
    () => planCreateThread({ ...baseOpts, args: { dmAgent: "codex", participants: ["codex"] } }),
    /cannot specify both dmAgent and participants/,
  );
  assert.throws(
    () => planCreateThread({ ...baseOpts, args: { dmAgent: "muse", projectId: "p1" } }),
    /cannot specify projectId for a DM thread/,
  );
  assert.throws(
    () => planCreateThread({ ...baseOpts, args: { participants: ["unknown-agent"] } }),
    /unknown agent/,
  );
  assert.throws(
    () => planCreateThread({ ...baseOpts, args: { participants: ["codex", "antigravity"] } }),
    /standalone-only agent antigravity/,
  );

  // Solo standalone-only thread is allowed
  const solo = planCreateThread({
    ...baseOpts,
    args: { projectId: "p1", participants: ["antigravity"] },
  });
  assert.deepEqual(solo.participants, ["antigravity"]);
  assert.equal(solo.responder, "antigravity");

  // Default shared thread responder does not hardcode "claude-code" when absent
  const shared = planCreateThread({
    ...baseOpts,
    args: { projectId: "p1" },
  });
  assert.equal(shared.responder, "codex");

  // Duplicate DM returns existing DM instead of creating a second one
  const dupDm = planCreateThread({
    ...baseOpts,
    args: { dmAgent: "codex" },
  });
  assert.equal(dupDm.existingDm?.id, "c-dm-codex");
});

test("validatePostMessageText rejects empty and whitespace-only strings", () => {
  assert.throws(() => validatePostMessageText(""), /empty/);
  assert.throws(() => validatePostMessageText("   \n\t "), /empty/);
  assert.throws(() => validatePostMessageText(null), /required/);
  assert.equal(validatePostMessageText("  hello world \n"), "hello world");
});

test("planSetThreadModel updates sessionPrefs without agentId, validates, and clears incompatible effort", () => {
  const dmChat = {
    id: "c-dm",
    title: "Codex DM",
    projectId: null,
    dmAgent: "codex",
    responder: "codex",
    sessions: {},
  };
  const sharedChat = {
    id: "c-shared",
    title: "Shared",
    projectId: null,
    dmAgent: null,
    participants: ["claude-code", "codex"],
    responder: "claude-code",
    sessions: {},
  };
  const agents = [{ id: "claude-code" }, { id: "codex" }];

  // Without agentId on DM: writes sessionPrefs["c-dm:codex"] instead of dead chat.model/effort
  const dmRes = planSetThreadModel({
    chat: dmChat,
    args: { model: "gpt-5.4", effort: "xhigh" },
    agents,
    participantsOfChat: () => ["codex"],
    modelsForAgent: modelsFor,
    sessionPrefs: {},
  });
  assert.deepEqual(dmRes.appliedAgents, ["codex"]);
  assert.deepEqual(dmRes.nextSessionPrefs["c-dm:codex"], { model: "gpt-5.4", effort: "xhigh" });

  // Changing model to gpt-5.4-mini (no xhigh) clears prior incompatible effort xhigh
  const dmDowngrade = planSetThreadModel({
    chat: dmChat,
    args: { model: "gpt-5.4-mini" },
    agents,
    participantsOfChat: () => ["codex"],
    modelsForAgent: modelsFor,
    sessionPrefs: dmRes.nextSessionPrefs,
  });
  assert.deepEqual(dmDowngrade.nextSessionPrefs["c-dm:codex"], { model: "gpt-5.4-mini" });

  // Shared thread without agentId applies model to matching agent(s) only
  const sharedModel = planSetThreadModel({
    chat: sharedChat,
    args: { model: "claude-opus-4-6" },
    agents,
    participantsOfChat: () => ["claude-code", "codex"],
    modelsForAgent: modelsFor,
    sessionPrefs: {},
  });
  assert.deepEqual(sharedModel.appliedAgents, ["claude-code"]);
  assert.deepEqual(sharedModel.nextSessionPrefs["c-shared:claude-code"], { model: "claude-opus-4-6" });
  assert.equal(sharedModel.nextSessionPrefs["c-shared:codex"], undefined);

  // Unknown model / incompatible effort / unknown agentId rejected
  assert.throws(
    () => planSetThreadModel({
      chat: dmChat,
      args: { model: "nonexistent" },
      agents,
      participantsOfChat: () => ["codex"],
      modelsForAgent: modelsFor,
    }),
    /unknown model/,
  );
  assert.throws(
    () => planSetThreadModel({
      chat: sharedChat,
      args: { agentId: "claude-code", model: "claude-haiku-4-5", effort: "high" },
      agents,
      participantsOfChat: () => ["claude-code", "codex"],
      modelsForAgent: modelsFor,
    }),
    /invalid effort/,
  );
  assert.throws(
    () => planSetThreadModel({
      chat: sharedChat,
      args: { agentId: "ghost", model: "gpt-5.4" },
      agents,
      participantsOfChat: () => ["claude-code", "codex"],
      modelsForAgent: modelsFor,
    }),
    /unknown agent/,
  );

  // Direct helper check for clearing incompatible effort on model change
  const cleared = applySessionModelPatches(
    { "c1:claude-code": { model: "claude-opus-4-6", effort: "max" } },
    "c1",
    ["claude-code"],
    { model: "claude-sonnet-4-6" },
    modelsFor,
  );
  assert.deepEqual(cleared["c1:claude-code"], { model: "claude-sonnet-4-6" });
});

test("selectMcpUrls prefers Tailscale IP over 127.0.0.1 for client config", () => {
  const both = selectMcpUrls(["http://127.0.0.1:18421", "http://100.64.12.34:18421"]);
  assert.equal(both.primaryUrl, "http://100.64.12.34:18421");
  assert.equal(both.usingTailscale, true);
  assert.deepEqual(both.tailscaleUrls, ["http://100.64.12.34:18421"]);
  assert.deepEqual(both.localUrls, ["http://127.0.0.1:18421"]);

  const localOnly = selectMcpUrls(["http://127.0.0.1:18421"]);
  assert.equal(localOnly.primaryUrl, "http://127.0.0.1:18421");
  assert.equal(localOnly.usingTailscale, false);
});

test("i18n translates MCP Server settings strings to English", () => {
  setLang("en");
  try {
    for (const ja of [
      "MCPサーバー",
      "サーバー",
      "状態：",
      "起動エラー：",
      "接続先：",
      "ローカル (localhost)",
      "無効にする",
      "有効にする",
      "状態を更新",
      "アクセストークン",
      "再生成",
      "アクセストークンを再生成",
      "再生成する",
      "MCP クライアント設定の例",
      "設定例をコピー",
    ]) {
      assert.notEqual(t(ja), ja, `missing EN translation for ${ja}`);
    }
  } finally {
    setLang("ja");
  }
});
