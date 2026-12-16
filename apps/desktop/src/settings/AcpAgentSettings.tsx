import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ACP_PRESETS, agentIdFor, splitArgs, type AcpPreset } from "../acp-agents";
import { t, tf } from "../i18n";
import { showToast } from "../toast";
import type { AdapterInfo } from "../types";

/** Adds agents that speak the Agent Client Protocol. */
export function AcpAgentSettings({ adapters, onAdded }: { adapters: AdapterInfo[]; onAdded: () => Promise<void> }) {
  const [paths, setPaths] = useState<Record<string, string | null> | null>(null);
  const [custom, setCustom] = useState<{ name: string; command: string; args: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const taken = adapters.map((a) => a.id);

  const check = () => {
    void invoke<Record<string, string | null>>("find_commands", { names: ACP_PRESETS.map((p) => p.command) })
      .then(setPaths)
      .catch(() => setPaths({}));
  };
  useEffect(check, []);

  async function add(agent: AcpPreset) {
    setAdding(true);
    try {
      await invoke("add_custom_agent", { ...agent, acp: true });
      showToast(tf("{name} を追加しました", { name: agent.name }), "info");
      setCustom(null);
      await onAdded();
    } catch (e) {
      showToast(String(e), "error");
    } finally {
      setAdding(false);
    }
  }

  const open = ACP_PRESETS.filter((p) => !taken.includes(p.id));
  const installed = open.filter((p) => paths?.[p.command]);
  const missing = open.filter((p) => !paths?.[p.command]);

  return <>
    <label className="adapter-sec-label">{t("エージェントを追加")}</label>
    <p className="dim small">{t("共通規格の Agent Client Protocol（ACP）に対応した CLI を使えます。CLI のインストールとサインインは、先にターミナルで済ませてください。")}</p>
    {installed.map((p) => (
      <div key={p.id} className="pref-row">
        <strong>{p.name}</strong>
        <span className="dim small mono acp-path">{paths?.[p.command]}</span>
        <button className="mini" disabled={adding} onClick={() => void add(p)}>{t("追加")}</button>
      </div>
    ))}
    {paths && missing.length > 0 && (
      <p className="dim small">
        {t("この PC で見つからなかったもの：")}{missing.map((p) => p.name).join(", ")}{" "}
        <button className="mini" onClick={check}>{t("再確認")}</button>
      </p>
    )}
    {custom ? (
      <div className="agent-pref">
        <div className="pref-row">
          <span className="dim small">{t("表示名")}</span>
          <input value={custom.name} maxLength={40} autoFocus onChange={(e) => setCustom({ ...custom, name: e.target.value })} />
        </div>
        <div className="pref-row">
          <span className="dim small">{t("起動コマンド")}</span>
          <input className="mono" value={custom.command} placeholder="my-agent" onChange={(e) => setCustom({ ...custom, command: e.target.value })} />
        </div>
        <div className="pref-row">
          <span className="dim small">{t("ACP で起動する引数")}</span>
          <input className="mono" value={custom.args} placeholder="acp" onChange={(e) => setCustom({ ...custom, args: e.target.value })} />
        </div>
        <div className="pref-row">
          <button className="mini" disabled={adding || !custom.name.trim() || !custom.command.trim()}
            onClick={() => void add({ id: agentIdFor(custom.name, taken), name: custom.name.trim(), command: custom.command.trim(), args: splitArgs(custom.args) })}>{t("追加")}</button>
          <button className="mini" onClick={() => setCustom(null)}>{t("キャンセル")}</button>
        </div>
      </div>
    ) : (
      <button className="mini" onClick={() => setCustom({ name: "", command: "", args: "acp" })}>{t("一覧にない CLI を追加…")}</button>
    )}
  </>;
}
