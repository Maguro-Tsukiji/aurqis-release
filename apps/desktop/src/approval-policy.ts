import { t } from "./i18n.ts";
export type ApprovalPolicyMode = "ask" | "auto-files" | "auto-all";

export interface ApprovalHostToolRef {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  outOfScope?: boolean;
}

export interface ApprovalEvalInput {
  kind: string;
  summary?: string;
  choices?: string[];
  hostTool?: ApprovalHostToolRef;
}

export interface AgentApprovalPrefs {
  approval?: string;
  execAllow?: boolean;
}

export type AutoApproveReason = "auto-all" | "auto-files" | "exec-allow";

export interface AutoDecisionResult {
  decision: "allow";
  reason: AutoApproveReason;
}

export interface TurnModelInfo {
  id: string;
  efforts?: string[];
  defaultEffort?: string | null;
  isDefault?: boolean;
}

export function normalizeApprovalPolicy(raw?: string): ApprovalPolicyMode {
  if (raw === "auto-all" || raw === "auto-files") return raw;
  return "ask";
}

export function evaluateApprovalPolicy(
  item: ApprovalEvalInput,
  prefs?: AgentApprovalPrefs,
  sessionMode?: string,
): AutoDecisionResult | null {
  const policy = normalizeApprovalPolicy(prefs?.approval);
  const execAllow = prefs?.execAllow === true;

  if (item.hostTool) {
    // Out-of-scope paths (spec v1.8) always require explicit user approval.
    if (item.hostTool.outOfScope) return null;
    if (item.hostTool.name === "write_file" || item.hostTool.name === "edit_file") {
      if (policy === "auto-all") return { decision: "allow", reason: "auto-all" };
      if (policy === "auto-files") return { decision: "allow", reason: "auto-files" };
      return null;
    }
    if (item.hostTool.name === "run_command") {
      if (sessionMode === "read-only") return null;
      if (execAllow) return { decision: "allow", reason: "exec-allow" };
      if (policy === "auto-all") return { decision: "allow", reason: "auto-all" };
      return null;
    }
    return null;
  }

  if (item.kind === "question") return null;
  if (Array.isArray(item.choices) && item.choices.length > 0 && !item.choices.includes("allow")) {
    return null;
  }

  const summary = (item.summary ?? "").trim();
  const isFile =
    /^filechange\b/i.test(summary) ||
    /^(write|edit|notebookedit)\b/i.test(summary) ||
    /file/i.test(item.kind);
  const isCommand =
    item.kind !== "plan" &&
    /^(command|bash|powershell|run_command)\b/i.test(summary);

  if (policy === "auto-all") return { decision: "allow", reason: "auto-all" };
  if (policy === "auto-files" && isFile) return { decision: "allow", reason: "auto-files" };
  if (execAllow && isCommand && sessionMode !== "read-only") {
    return { decision: "allow", reason: "exec-allow" };
  }
  return null;
}

export function autoApproveReasonLabel(reason: AutoApproveReason): string {
  if (reason === "auto-all") return t("ポリシー「すべて自動」");
  if (reason === "auto-files") return t("ポリシー「ファイル変更は自動」");
  return t("「承認なしで実行（exec=allow）」");
}

export function resolveTurnSendOverrides(opts: {
  role?: string;
  prefs?: { model?: string; effort?: string; execAllow?: boolean; approval?: string };
  sessionPrefs?: { model?: string; effort?: string };
  models?: TurnModelInfo[];
}): {
  mode: "plan" | "edit";
  approvalMode: ApprovalPolicyMode;
  execAllow: boolean;
  execAllowConfirmed: boolean;
  model: string | null;
  effort: string | null;
} {
  const mode = opts.role === "plan" ? "plan" : "edit";
  const approvalMode = normalizeApprovalPolicy(opts.prefs?.approval);
  const execAllow = opts.prefs?.execAllow === true;
  const models = opts.models ?? [];
  const defaultModel = models.find((m) => m.isDefault);
  const rawModel = (opts.sessionPrefs?.model || opts.prefs?.model || "").trim();
  const model = rawModel || defaultModel?.id || null;
  const effModel =
    models.find((m) => m.id === (rawModel || defaultModel?.id)) ??
    defaultModel ??
    models[0];
  const rawEffort = (opts.sessionPrefs?.effort || opts.prefs?.effort || "").trim();
  const supportedEfforts = effModel?.efforts ?? [];
  const defaultEffort =
    effModel?.defaultEffort &&
    (supportedEfforts.length === 0 || supportedEfforts.includes(effModel.defaultEffort))
      ? effModel.defaultEffort
      : null;

  let effort: string | null = null;
  if (rawEffort) {
    if (supportedEfforts.length === 0 || supportedEfforts.includes(rawEffort)) {
      effort = rawEffort;
    } else {
      effort = defaultEffort;
    }
  } else {
    effort = defaultEffort;
  }

  return {
    mode,
    approvalMode,
    execAllow,
    execAllowConfirmed: execAllow,
    model,
    effort,
  };
}
