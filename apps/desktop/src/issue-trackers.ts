import { invoke } from "@tauri-apps/api/core";
import { t } from "./i18n.ts";

export type TrackerId = "linear" | "jira";
export interface TrackerAccount { name: string; site: string; email: string }
export type TrackerState = Record<TrackerId, TrackerAccount | null>;
export interface TrackerIssue {
  key: string; title: string; url: string; body: string; status: string;
  priority: string; labels: string[]; branch: string; updatedAt: string;
}

export const TRACKER_NAMES: Record<TrackerId, string> = { linear: "Linear", jira: "Jira" };
export const TRACKER_TOKEN_PAGES: Record<TrackerId, string> = {
  linear: "https://linear.app/settings/account/security",
  jira: "https://id.atlassian.com/manage-profile/security/api-tokens",
};

export const trackerState = () => invoke<TrackerState>("tracker_state");
export const connectTracker = (tracker: TrackerId, token: string, site: string, email: string) =>
  invoke<TrackerState>("tracker_connect", { tracker, token, site, email });
export const disconnectTracker = (tracker: TrackerId) => invoke<TrackerState>("tracker_disconnect", { tracker });
export const trackerIssues = (tracker: TrackerId, search: string) => invoke<TrackerIssue[]>("tracker_issues", { tracker, search });

export function trackerError(reason: unknown): string {
  const code = String(reason);
  if (code === "unauthorized") return t("認証に失敗しました。キーと入力内容を確認してください。");
  if (code === "invalid_site") return t("Jira のサイトは https のアドレスで入力してください（例: example.atlassian.net）");
  return code;
}

/** The draft for a new thread. The user reads it before it is sent. */
export function trackerPrompt(issue: TrackerIssue): { title: string; prompt: string } {
  const body = issue.body.trim();
  const excerpt = body.length > 2000 ? `${body.slice(0, 2000)}…` : body;
  return {
    title: `${issue.key} ${issue.title}`.slice(0, 80),
    prompt: [
      `${issue.key}「${issue.title}」`, issue.url, ...(issue.branch ? [`ブランチ名: ${issue.branch}`] : []),
      ...(excerpt ? ["", excerpt] : []), "", "この課題について確認し、対応方針と実装を進めてください。",
    ].join("\n"),
  };
}
