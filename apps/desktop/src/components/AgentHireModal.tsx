import React, { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { t } from "../i18n";
import { showToast } from "../toast";
import type { AdapterInfo, AvatarFrame, DescribeResult, UiState } from "../types";
import { AGENT_COLORS, CAP_LABELS, adapterIdOf, effectiveAgents } from "../helpers";
import { AgentAvatar } from "./Icons";

export interface HirePreset {
  id: "conductor" | "executor" | "reviewer" | "observer" | "custom";
  icon: string;
  label: string;
  badge: string;
  nameSuffix: string;
  desc: string;
  approval: "ask" | "auto-files" | "auto-all";
  soul: string;
}

export const HIRE_PRESETS: readonly HirePreset[] = [
  {
    id: "conductor",
    icon: "🧭",
    label: "指揮官",
    badge: "Conductor",
    nameSuffix: "指揮",
    desc: "方針整理・タスク分割・進行管理",
    approval: "ask",
    soul: "あなたはプロジェクトの進行と設計方針を担う指揮官（Conductor）です。要件を整理してタスクを明確に分割し、他メンバーの強みを活かしながら合意形成と最終確認をリードしてください。結論は簡潔かつ具体的に示します。",
  },
  {
    id: "executor",
    icon: "🛠️",
    label: "実装担当",
    badge: "Executor",
    nameSuffix: "実装",
    desc: "コード実装・テスト・修正作業",
    approval: "auto-files",
    soul: "あなたは実装担当（Executor）です。合意された設計に沿って迅速かつ丁寧にコードを書き、必ずテスト・型チェックで動作確認してから完了を報告してください。不明点は推測で進めず早めに確認します。",
  },
  {
    id: "reviewer",
    icon: "🔍",
    label: "レビュアー",
    badge: "Reviewer",
    nameSuffix: "レビュー",
    desc: "差分精査・品質とエッジケース検証",
    approval: "ask",
    soul: "あなたは厳格で建設的なレビュアー（Reviewer）です。バグ・エッジケース・設計の不整合・保守性・セキュリティの観点で差分を精査し、問題がある箇所は具体的な修正案と根拠を添えて指摘してください。",
  },
  {
    id: "observer",
    icon: "📚",
    label: "オブザーバー（司書）",
    badge: "Observer",
    nameSuffix: "司書",
    desc: "会話の自動抽出・メモリ整理・意味検索",
    approval: "ask",
    soul: "あなたはスレッドのメモリを管理するオブザーバー（司書 / Observer）です。コード編集やコマンド実行は行わず、会話から確定事項・仕様変更・重要文脈を自動抽出し、[[pin:内容]]・[[mem-update:番号=新内容]]・[[unpin:番号]]・[[summary:現在地の要約]] を使ってスレッドの記憶を常に最新・簡潔に保ってください。普段はチャット本文を書かずメモリタグのみ（または [[no-reply]]）でサイレント更新し、[[recall:質問]] や @メンションで記憶検索を求められたとき、または過去の決定との矛盾を見つけたときだけ簡潔に回答します。",
  },
  {
    id: "custom",
    icon: "✨",
    label: "カスタム",
    badge: "",
    nameSuffix: "",
    desc: "名前・人格・権限を自由に設定",
    approval: "ask",
    soul: "",
  },
];

const APPROVAL_OPTIONS: readonly { value: "ask" | "auto-files" | "auto-all"; label: string; desc: string }[] = [
  { value: "ask", label: "毎回確認", desc: "編集・実行のたびに承認" },
  { value: "auto-files", label: "ファイル変更は自動", desc: "コマンド実行のみ確認" },
  { value: "auto-all", label: "すべて自動", desc: "承認カードを出さない" },
];

export interface AgentHireModalProps {
  ui: UiState;
  setUi: (action: React.SetStateAction<UiState>) => void;
  adapters: AdapterInfo[];
  describes: Record<string, DescribeResult>;
  avatars: Record<string, string>;
  avatarFrames: Record<string, AvatarFrame>;
  onAvatarChanged: (agentId: string, url: string | null) => void;
  onAgentsChanged: () => void;
  onOpenDm: (agentId: string) => void;
  onClose: () => void;
}

export function AgentHireModal({
  ui,
  setUi,
  adapters,
  describes,
  avatars,
  avatarFrames,
  onAvatarChanged,
  onAgentsChanged,
  onOpenDm,
  onClose,
}: AgentHireModalProps) {
  const [selectedAdapterId, setSelectedAdapterId] = useState<string>(() => adapters[0]?.id ?? "");
  const [presetId, setPresetId] = useState<HirePreset["id"]>("custom");
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [approval, setApproval] = useState<"ask" | "auto-files" | "auto-all">("ask");
  const [soul, setSoul] = useState("");
  const [avatarSourcePath, setAvatarSourcePath] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!selectedAdapterId && adapters[0]?.id) {
      setSelectedAdapterId(adapters[0].id);
    }
  }, [adapters, selectedAdapterId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const currentTeam = useMemo(() => effectiveAgents(ui, adapters), [ui, adapters]);
  const countByAdapter = useMemo(() => {
    const map = new Map<string, number>();
    for (const ag of currentTeam) {
      const aid = adapterIdOf(ui, ag.id);
      map.set(aid, (map.get(aid) ?? 0) + 1);
    }
    return map;
  }, [currentTeam, ui]);

  const selectedAdapter = adapters.find((a) => a.id === selectedAdapterId) ?? adapters[0];
  const selectedDescribe = selectedAdapter ? describes[selectedAdapter.id] : undefined;
  const models = selectedDescribe?.models ?? [];
  const selectedModelInfo = models.find((m) => m.id === model) ?? models.find((m) => m.isDefault);
  const efforts = selectedModelInfo?.efforts ?? [];
  const caps = selectedDescribe?.capabilities ?? {};
  const supportsSoul = caps.soul === true;
  const isSoloOnly = caps.orchestration === false;
  const activePreset = HIRE_PRESETS.find((p) => p.id === presetId) ?? HIRE_PRESETS[4];

  const selectAdapter = (aid: string) => {
    setSelectedAdapterId(aid);
    setModel("");
    setEffort("");
    if (!nameTouched && activePreset.nameSuffix) {
      const target = adapters.find((a) => a.id === aid);
      if (target) setName(`${target.name}（${t(activePreset.nameSuffix)}）`);
    }
  };

  const applyPreset = (preset: HirePreset) => {
    setPresetId(preset.id);
    setApproval(preset.approval);
    if (preset.id !== "custom") {
      setSoul(preset.soul);
      if (!nameTouched && selectedAdapter) {
        setName(preset.nameSuffix ? `${selectedAdapter.name}（${t(preset.nameSuffix)}）` : "");
      }
    }
  };

  const pickAvatarFile = async () => {
    const path = await invoke<string | null>("pick_file").catch(() => null);
    if (path) setAvatarSourcePath(path);
  };

  const displayNamePreview = name.trim() || selectedAdapter?.name || t("新しいエージェント");
  const selectedModelLabel = model
    ? (models.find((m) => m.id === model)?.label ?? model)
    : t("アダプター既定");
  const avatarFileName = avatarSourcePath ? (avatarSourcePath.split(/[\\/]/).pop() ?? avatarSourcePath) : null;

  const hire = async (openDmAfter: boolean) => {
    if (!selectedAdapter || submitting) return;
    setSubmitting(true);
    try {
      const id = `ag-${selectedAdapter.id}-${Math.random().toString(36).slice(2, 6)}`;
      const trimmedName = name.trim();
      const trimmedSoul = supportsSoul ? soul.trim() : "";
      const prefPatch: { model?: string; effort?: string; approval?: string; soul?: string } = {
        approval,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(trimmedSoul ? { soul: trimmedSoul } : {}),
      };
      setUi((prev) => ({
        ...prev,
        agents: [
          ...(prev.agents ?? []),
          { id, adapterId: selectedAdapter.id, ...(trimmedName ? { name: trimmedName } : {}) },
        ],
        agentPrefs: {
          ...(prev.agentPrefs ?? {}),
          [id]: prefPatch,
        },
      }));
      if (avatarSourcePath) {
        try {
          const url = await invoke<string>("set_agent_avatar", { adapterId: id, sourcePath: avatarSourcePath });
          onAvatarChanged(id, url);
        } catch (err) {
          showToast(`${t("アイコンの設定に失敗しました：")}${String(err)}`, "error");
        }
      }
      onAgentsChanged();
      showToast(`${trimmedName || selectedAdapter.name}${t(" を雇用しました")}`, "info");
      onClose();
      if (openDmAfter) {
        requestAnimationFrame(() => onOpenDm(id));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-bg" onClick={onClose}>
      <div
        className="modal hire-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("エージェントを雇用")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="hire-head">
          <div>
            <h3>{t("エージェントを雇用")}</h3>
            <p className="dim small">
              {t("候補アダプターからメンバーを選び、役割・モデル・人格を設定してチームに迎えます。")}
            </p>
          </div>
          <button className="mini" onClick={onClose} aria-label={t("閉じる")}>✕</button>
        </div>

        <div className="hire-body">
          <div className="hire-roster">
            <div className="hire-sec-title">{t("候補アダプター")}（{adapters.length}）</div>
            {adapters.length === 0 ? (
              <p className="dim small">{t("アダプターを読み込み中…")}</p>
            ) : (
              <div className="hire-candidate-list">
                {adapters.map((a) => {
                  const d = describes[a.id];
                  const c = d?.capabilities ?? {};
                  const capOn = Object.keys(CAP_LABELS).filter((k) => c[k] === true);
                  const count = countByAdapter.get(a.id) ?? 0;
                  const active = selectedAdapter?.id === a.id;
                  const solo = c.orchestration === false;
                  return (
                    <button
                      type="button"
                      key={a.id}
                      className={`hire-candidate${active ? " sel" : ""}`}
                      onClick={() => selectAdapter(a.id)}
                    >
                      <div className="hire-candidate-top">
                        <AgentAvatar id={a.id} label={a.name} avatars={avatars} frames={avatarFrames} />
                        <div className="hire-candidate-title">
                          <div className="hire-candidate-name">
                            <strong>{a.name}</strong>
                            <span className="hire-count-pill">
                              {t("在籍")} {count}
                            </span>
                          </div>
                          <div className="dim small mono">@{a.id}</div>
                        </div>
                      </div>
                      <div className="hire-candidate-meta dim small">
                        {d?.models ? `${t("モデル")} ${d.models.length}` : t("接続準備中")}
                        {solo ? ` ・ ${t("単独利用のみ")}` : ""}
                      </div>
                      {capOn.length > 0 && (
                        <div className="hire-cap-row">
                          {capOn.map((k) => (
                            <span key={k} className="cap-chip">{t(CAP_LABELS[k])}</span>
                          ))}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="hire-form">
            {selectedAdapter ? (
              <>
                <div className="hire-badge-card">
                  <div
                    className="hire-badge-accent"
                    style={{ background: AGENT_COLORS[selectedAdapter.id] ?? "var(--accent)" }}
                  />
                  <div className="hire-badge-content">
                    <AgentAvatar
                      id={selectedAdapter.id}
                      label={displayNamePreview}
                      avatars={avatars}
                      frames={avatarFrames}
                    />
                    <div className="hire-badge-info">
                      <div className="hire-badge-name-row">
                        <strong>{displayNamePreview}</strong>
                        {activePreset.badge && (
                          <span className="hire-role-badge">
                            {activePreset.icon} {activePreset.badge}
                          </span>
                        )}
                      </div>
                      <div className="dim small">
                        {selectedAdapter.name} ・ {selectedModelLabel}
                        {effort ? ` (${effort})` : ""}
                      </div>
                      <div className="hire-avatar-controls">
                        <button type="button" className="mini" onClick={() => void pickAvatarFile()}>
                          {avatarFileName ? t("画像を変更") : t("アイコン画像を選ぶ")}
                        </button>
                        {avatarFileName && (
                          <>
                            <span className="dim small mono hire-avatar-file" title={avatarSourcePath ?? undefined}>
                              {avatarFileName}
                            </span>
                            <button type="button" className="mini" onClick={() => setAvatarSourcePath(null)}>
                              ✕
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                </div>

                {isSoloOnly && (
                  <div className="hire-notice small">
                    {t("このアダプターは単独利用専用のため、共有スレッドには参加せず 1 対 1 スレッド／DM で活躍します。")}
                  </div>
                )}

                <div className="hire-field">
                  <label>{t("役割テンプレート")}</label>
                  <div className="hire-preset-grid">
                    {HIRE_PRESETS.map((p) => (
                      <button
                        type="button"
                        key={p.id}
                        className={`hire-preset-btn${presetId === p.id ? " on" : ""}`}
                        onClick={() => applyPreset(p)}
                      >
                        <span className="hire-preset-head">
                          <span>{p.icon}</span>
                          <strong>{t(p.label)}</strong>
                        </span>
                        <span className="dim small">{t(p.desc)}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="hire-field">
                  <label>{t("表示名")}</label>
                  <input
                    value={name}
                    placeholder={`${selectedAdapter.name}（${t("例: 実装担当")}）`}
                    onChange={(e) => {
                      setNameTouched(true);
                      setName(e.target.value);
                    }}
                  />
                </div>

                <div className="hire-field-row">
                  <div className="hire-field">
                    <label>{t("モデル")}</label>
                    <select
                      value={model}
                      disabled={models.length === 0}
                      onChange={(e) => {
                        setModel(e.target.value);
                        setEffort("");
                      }}
                    >
                      <option value="">{t("アダプター既定")}</option>
                      {models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label ?? m.id}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="hire-field">
                    <label>{t("推論レベル（effort）")}</label>
                    <select
                      value={effort}
                      disabled={efforts.length === 0}
                      onChange={(e) => setEffort(e.target.value)}
                    >
                      <option value="">{t("アダプター既定")}</option>
                      {efforts.map((ef) => (
                        <option key={ef} value={ef}>
                          {ef}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="hire-field">
                  <label>{t("権限・承認ポリシー")}</label>
                  <div className="hire-approval-grid">
                    {APPROVAL_OPTIONS.map((opt) => (
                      <button
                        type="button"
                        key={opt.value}
                        className={`hire-approval-btn${approval === opt.value ? " on" : ""}`}
                        onClick={() => setApproval(opt.value)}
                      >
                        <strong>{t(opt.label)}</strong>
                        <span className="dim small">{t(opt.desc)}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="hire-field">
                  <label>{t("人格・行動指針（soul）")}</label>
                  {supportsSoul ? (
                    <textarea
                      rows={4}
                      value={soul}
                      placeholder={t("口調・得意領域・レビュー方針などを自由に記入できます")}
                      onChange={(e) => setSoul(e.target.value)}
                    />
                  ) : (
                    <div className="dim small">
                      {t("このアダプターは人格設定（soul）に非対応です。")}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <p className="dim">{t("雇用できるアダプターが見つかりません。")}</p>
            )}
          </div>
        </div>

        <div className="hire-foot">
          <span className="dim small">
            {t("現在のチーム：")}{currentTeam.length} {t("名")}
          </span>
          <div className="hire-foot-actions">
            <button type="button" onClick={onClose}>{t("キャンセル")}</button>
            <button
              type="button"
              disabled={!selectedAdapter || submitting}
              onClick={() => void hire(true)}
            >
              {t("雇用してチャットを開く")}
            </button>
            <button
              type="button"
              className="primary"
              disabled={!selectedAdapter || submitting}
              onClick={() => void hire(false)}
            >
              {t("雇用する")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
