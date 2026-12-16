import { t, tf } from "./i18n.ts";

// Stored text marks these states, so both UI languages (and older Japanese data) have to match.
export const isFailureNote = (m: { kind: string; text: string } | undefined): boolean =>
  m?.kind === "system" && /^(失敗:|Failed:)/.test(m.text);
export const isUntitledThread = (title: string | undefined): boolean => title === "新しいスレッド" || title === "New thread";

const failureKind = (kind: string | undefined): string => {
  switch (kind) {
    case "auth_missing": return t("サインインしていません");
    case "auth_expired": return t("サインインの期限が切れています");
    case "rate_limited": return t("使用量の上限に達しました");
    case "timeout": return t("時間内に応答がありませんでした");
    case "crashed": return t("エージェントが途中で終了しました");
    case "interrupted": return t("中断されました");
    case "not_found": return t("必要なものが見つかりません");
    case "protocol_error": return t("エージェントとのやり取りに失敗しました");
    default: return t("原因不明のエラー");
  }
};
/** Adapters report the reason in `detail` (protocol v1, turn.failed / session.failed). */
export const failureNote = (name: string, e: { errorKind?: string; detail?: string }): string => {
  const kind = failureKind(e.errorKind);
  const detail = e.detail?.trim();
  return tf("失敗: {name}：{reason}", { name, reason: detail ? tf("{kind}（{detail}）", { kind, detail }) : kind });
};
