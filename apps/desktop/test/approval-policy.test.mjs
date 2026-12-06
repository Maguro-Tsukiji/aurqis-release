import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateApprovalPolicy,
  resolveTurnSendOverrides,
} from "../src/approval-policy.ts";

test("evaluateApprovalPolicy handles ask / auto-files / auto-all / execAllow", () => {
  const fileCard = { kind: "tool", summary: "fileChange app.ts", choices: ["allow", "deny"] };
  const cmdCard = { kind: "tool", summary: "command git status", choices: ["allow", "deny"] };
  const bashCard = { kind: "tool", summary: "Bash", choices: ["allow", "deny"] };
  const planCard = { kind: "plan", summary: "Plan ready for approval", choices: ["allow", "deny"] };
  const questionCard = { kind: "question", summary: "Which branch?", choices: ["allow", "deny"] };

  assert.equal(evaluateApprovalPolicy(fileCard, { approval: "ask", execAllow: false }), null);
  assert.equal(evaluateApprovalPolicy(cmdCard, { approval: "ask", execAllow: false }), null);

  assert.deepEqual(
    evaluateApprovalPolicy(fileCard, { approval: "auto-files", execAllow: false }),
    { decision: "allow", reason: "auto-files" },
  );
  assert.equal(evaluateApprovalPolicy(cmdCard, { approval: "auto-files", execAllow: false }), null);
  assert.equal(evaluateApprovalPolicy(planCard, { approval: "auto-files", execAllow: false }), null);

  assert.deepEqual(
    evaluateApprovalPolicy(cmdCard, { approval: "ask", execAllow: true }),
    { decision: "allow", reason: "exec-allow" },
  );
  assert.deepEqual(
    evaluateApprovalPolicy(bashCard, { approval: "auto-files", execAllow: true }),
    { decision: "allow", reason: "exec-allow" },
  );
  // Read-only sessions never auto-allow commands even if execAllow is toggled on.
  assert.equal(
    evaluateApprovalPolicy(cmdCard, { approval: "ask", execAllow: true }, "read-only"),
    null,
  );

  assert.deepEqual(
    evaluateApprovalPolicy(cmdCard, { approval: "auto-all", execAllow: false }),
    { decision: "allow", reason: "auto-all" },
  );
  assert.deepEqual(
    evaluateApprovalPolicy(planCard, { approval: "auto-all", execAllow: false }),
    { decision: "allow", reason: "auto-all" },
  );
  assert.equal(
    evaluateApprovalPolicy(questionCard, { approval: "auto-all", execAllow: true }),
    null,
  );
});

test("evaluateApprovalPolicy respects hostTool rules and out-of-scope guard", () => {
  const writeTool = {
    kind: "tool",
    summary: "write_file src/a.ts",
    choices: ["allow", "deny"],
    hostTool: { callId: "c1", name: "write_file", args: { path: "src/a.ts" } },
  };
  const cmdTool = {
    kind: "tool",
    summary: "run_command ls",
    choices: ["allow", "deny"],
    hostTool: { callId: "c2", name: "run_command", args: { command: "ls" } },
  };
  const outsideTool = {
    kind: "tool",
    summary: "write_file /etc/hosts",
    choices: ["allow", "deny"],
    hostTool: { callId: "c3", name: "write_file", args: { path: "/etc/hosts" }, outOfScope: true },
  };

  assert.deepEqual(
    evaluateApprovalPolicy(writeTool, { approval: "auto-files", execAllow: false }),
    { decision: "allow", reason: "auto-files" },
  );
  assert.deepEqual(
    evaluateApprovalPolicy(cmdTool, { approval: "ask", execAllow: true }),
    { decision: "allow", reason: "exec-allow" },
  );
  assert.equal(
    evaluateApprovalPolicy(outsideTool, { approval: "auto-all", execAllow: true }),
    null,
  );
});

test("resolveTurnSendOverrides resolves latest policy, model, effort and guards stale efforts", () => {
  const models = [
    { id: "gpt-5.4", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: true },
    { id: "gpt-mini", efforts: ["low"], defaultEffort: "low", isDefault: false },
  ];

  assert.deepEqual(
    resolveTurnSendOverrides({
      role: "edit",
      prefs: { approval: "auto-all", execAllow: true, model: "gpt-5.4", effort: "high" },
      models,
    }),
    {
      mode: "edit",
      approvalMode: "auto-all",
      execAllow: true,
      execAllowConfirmed: true,
      model: "gpt-5.4",
      effort: "high",
    },
  );

  // Thread model override with an incompatible effort falls back to the new model's defaultEffort.
  assert.deepEqual(
    resolveTurnSendOverrides({
      role: "plan",
      prefs: { approval: "ask", execAllow: true, model: "gpt-5.4", effort: "high" },
      sessionPrefs: { model: "gpt-mini" },
      models,
    }),
    {
      mode: "plan",
      approvalMode: "ask",
      execAllow: true,
      execAllowConfirmed: true,
      model: "gpt-mini",
      effort: "low",
    },
  );

  // Resetting prefs back to default selects isDefault model and defaultEffort.
  assert.deepEqual(
    resolveTurnSendOverrides({
      role: "edit",
      prefs: { approval: "auto-files", execAllow: false },
      models,
    }),
    {
      mode: "edit",
      approvalMode: "auto-files",
      execAllow: false,
      execAllowConfirmed: false,
      model: "gpt-5.4",
      effort: "medium",
    },
  );
});
