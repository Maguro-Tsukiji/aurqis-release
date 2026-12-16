import React, { useState } from "react";
import { ACTION_BUTTONS, BUNDLED_THEMES } from "./bundled-themes";
import {
  MAX_THEME_CSS_LENGTH,
  THEMES,
  THEME_PRESETS,
  findBlockedThemeCss,
  findBundledTheme,
  findSavedTheme,
  isLightColor,
  normalizeHex,
  parseCustomThemeImport,
  resolveThemeColors,
  sanitizeThemeColors,
  serializeCustomThemeExport,
  themeCssSource,
  themeStyleVars,
  type CustomThemeColors,
  type ThemeStateLike,
} from "./theme";

const COLOR_GROUPS: { title: string; items: { key: keyof CustomThemeColors; label: string }[] }[] = [
  {
    title: "画面とサーフェス",
    items: [
      { key: "bg", label: "背景" },
      { key: "panel", label: "サイドバー・パネル" },
      { key: "panel2", label: "カード・入力欄" },
      { key: "line", label: "境界線" },
    ],
  },
  {
    title: "文字とアクセント",
    items: [
      { key: "text", label: "メイン文字" },
      { key: "dim", label: "補助文字" },
      { key: "accent", label: "アクセント" },
      { key: "accent2", label: "アクセント 2" },
    ],
  },
  {
    title: "チャットと状態",
    items: [
      { key: "userBubble", label: "自分の吹き出し" },
      { key: "agentBubble", label: "エージェントの吹き出し" },
      { key: "ok", label: "正常・オンライン" },
      { key: "danger", label: "警告・エラー" },
    ],
  },
  {
    title: "ターミナル",
    items: [
      { key: "termBg", label: "ターミナル背景" },
      { key: "termFg", label: "ターミナル文字" },
    ],
  },
];

const CSS_SNIPPETS: { label: string; css: string }[] = [
  {
    label: "吹き出し：まるい",
    css: `.bubble { border-radius: 22px; padding: 10px 16px; }`,
  },
  {
    label: "吹き出し：四角",
    css: `.bubble { border-radius: 2px; }`,
  },
  {
    label: "吹き出し：しっぽ付き",
    css: `.bubble { position: relative; }
.agent-b { border-bottom-left-radius: 0; margin-left: 8px; }
.user-b { border-bottom-right-radius: 0; margin-right: 8px; }
.agent-b::before, .user-b::after { content: ""; position: absolute; bottom: 0; width: 9px; height: 13px; }
.agent-b::before { left: -8px; background: var(--agent-bubble); clip-path: polygon(100% 0, 100% 100%, 0 100%); }
.user-b::after { right: -8px; background: var(--user-bubble); clip-path: polygon(0 0, 100% 100%, 0 100%); }`,
  },
  {
    label: "ボタン：四角",
    css: `${ACTION_BUTTONS} { border-radius: 2px; }`,
  },
  {
    label: "ボタン：ピル型",
    css: `${ACTION_BUTTONS} { border-radius: 999px; }`,
  },
  {
    label: "ボタン：立体",
    css: `${ACTION_BUTTONS} { box-shadow: 0 3px 0 rgba(0, 0, 0, .35); }
:is(${ACTION_BUTTONS}):active { transform: translateY(2px); box-shadow: 0 1px 0 rgba(0, 0, 0, .35); }`,
  },
];

export function ThemeSettingsSection({
  ui,
  onSelectTheme,
  onUpdateColor,
  onApplyCustomColors,
  onUpdateCss,
  onToggleCss,
  onSaveNamedTheme,
  onDeleteSavedTheme,
  t,
}: {
  ui: ThemeStateLike;
  onSelectTheme: (themeId: string) => void;
  onUpdateColor: (key: keyof CustomThemeColors, hex: string) => void;
  onApplyCustomColors: (colors: CustomThemeColors, css?: string) => void;
  onUpdateCss: (css: string) => void;
  onToggleCss: (enabled: boolean) => void;
  onSaveNamedTheme: (name: string, colors: CustomThemeColors) => void;
  onDeleteSavedTheme: (id: string) => void;
  t: (ja: string) => string;
}) {
  const savedActive = findSavedTheme(ui);
  const activeColors = resolveThemeColors(ui);
  const customDraftColors = ui.customTheme
    ? sanitizeThemeColors(ui.customTheme, THEME_PRESETS.dark)
    : activeColors;
  const bundledActive = findBundledTheme(ui.theme);
  const editingPreset = ui.theme in THEME_PRESETS;
  // On a preset the editor shows the "custom" draft, so typing extends it
  // instead of overwriting it.
  const cssText = editingPreset ? (ui.customCss ?? "") : themeCssSource(ui);
  const cssProblem = findBlockedThemeCss(cssText);

  const appendSnippet = (snippet: string) => {
    onUpdateCss(cssText.trim() ? `${cssText.trimEnd()}\n\n${snippet}\n` : `${snippet}\n`);
  };

  const [basePreset, setBasePreset] = useState<string>(
    ui.theme in THEME_PRESETS ? ui.theme : "dark",
  );
  const [hexDrafts, setHexDrafts] = useState<Record<string, string>>({});
  const [saveName, setSaveName] = useState("");
  const [copied, setCopied] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importError, setImportError] = useState("");

  const activeName = savedActive
    ? savedActive.name
    : bundledActive
      ? t(bundledActive.label)
      : ui.theme === "custom"
      ? t("カスタム")
      : t(THEMES.find((x) => x.id === ui.theme)?.label ?? "ダーク");

  const handleHexChange = (key: keyof CustomThemeColors, raw: string) => {
    setHexDrafts((prev) => ({ ...prev, [key]: raw }));
    const hex = normalizeHex(raw);
    if (hex) onUpdateColor(key, hex);
  };

  const handleHexBlur = (key: keyof CustomThemeColors) => {
    setHexDrafts((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleApplyBase = () => {
    const preset = THEME_PRESETS[basePreset] ?? THEME_PRESETS.dark;
    setHexDrafts({});
    onApplyCustomColors({ ...preset });
  };

  const handleCopyJson = () => {
    const payload = serializeCustomThemeExport(activeName, activeColors, themeCssSource(ui));
    void navigator.clipboard?.writeText(payload).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }).catch(() => undefined);
  };

  const handleImport = () => {
    const res = parseCustomThemeImport(importText);
    if (!res.ok) {
      setImportError(
        res.error === "invalid_json"
          ? t("JSON の形式が正しくありません。")
          : res.error === "blocked_css"
            ? t("テーマの CSS に使用できない記述（外部 URL や @import など）が含まれています。")
            : t("有効なテーマカラーが見つかりませんでした。"),
      );
      return;
    }
    setHexDrafts({});
    setImportError("");
    onApplyCustomColors(res.colors, res.css);
    if (res.name && !saveName.trim()) setSaveName(res.name);
    setImportOpen(false);
    setImportText("");
  };

  const previewStyle = themeStyleVars(activeColors) as React.CSSProperties;
  const previewTone = isLightColor(activeColors.bg) ? "light" : "dark";

  return (
    <>
      <p className="dim small">{t("アプリ全体の配色テーマを選択します。")}</p>
      <div className="theme-options">
        {THEMES.map((th) => (
          <button
            key={th.id}
            type="button"
            className={`theme-opt ${ui.theme === th.id ? "on" : ""}`}
            onClick={() => {
              setHexDrafts({});
              onSelectTheme(th.id);
            }}
          >
            <span className="theme-opt-main">
              <span className="theme-swatch" data-sw={th.id} />
              <span>{t(th.label)}</span>
            </span>
            {ui.theme === th.id && <span>✓</span>}
          </button>
        ))}

        {BUNDLED_THEMES.map((bt) => {
          const id = `bundled:${bt.id}`;
          const isOn = ui.theme === id;
          return (
            <button
              key={bt.id}
              type="button"
              className={`theme-opt ${isOn ? "on" : ""}`}
              onClick={() => {
                setHexDrafts({});
                onSelectTheme(id);
              }}
            >
              <span className="theme-opt-main">
                <span
                  className="theme-swatch"
                  style={{ background: `linear-gradient(135deg, ${bt.colors.panel} 55%, ${bt.colors.accent} 55%)` }}
                />
                <span>{t(bt.label)}</span>
                <span className="theme-custom-tag">{t("同梱")}</span>
              </span>
              {isOn && <span>✓</span>}
            </button>
          );
        })}

        {(ui.customThemes ?? []).map((st) => {
          const id = `saved:${st.id}`;
          const isOn = ui.theme === id;
          return (
            <div key={st.id} className={`theme-opt-row ${isOn ? "on" : ""}`}>
              <button
                type="button"
                className={`theme-opt ${isOn ? "on" : ""}`}
                onClick={() => {
                  setHexDrafts({});
                  onSelectTheme(id);
                }}
              >
                <span className="theme-opt-main">
                  <span
                    className="theme-swatch"
                    style={{
                      background: `linear-gradient(135deg, ${st.colors.panel} 55%, ${st.colors.accent} 55%)`,
                    }}
                  />
                  <span>{st.name}</span>
                  <span className="theme-custom-tag">{t("保存済み")}</span>
                </span>
                {isOn && <span>✓</span>}
              </button>
              <button
                type="button"
                className="mini theme-del-btn"
                title={t("削除")}
                onClick={() => onDeleteSavedTheme(st.id)}
              >
                {t("削除")}
              </button>
            </div>
          );
        })}

        <button
          type="button"
          className={`theme-opt ${ui.theme === "custom" ? "on" : ""}`}
          onClick={() => {
            setHexDrafts({});
            onSelectTheme("custom");
          }}
        >
          <span className="theme-opt-main">
            <span
              className="theme-swatch"
              style={{
                background: `linear-gradient(135deg, ${customDraftColors.panel} 55%, ${customDraftColors.accent} 55%)`,
              }}
            />
            <span>{t("カスタム")}</span>
          </span>
          {ui.theme === "custom" && <span>✓</span>}
        </button>
      </div>

      <label className="adapter-sec-label">{t("テーマをカスタマイズ")}</label>
      <div className="theme-custom-box">
        <div className="theme-custom-head">
          <strong>{t("配色エディタ")}</strong>
          <span className="theme-custom-badge">
            {savedActive
              ? `${t("編集中")}: ${savedActive.name}`
              : ui.theme === "custom"
                ? `${t("編集中")}: ${t("カスタム")}`
                : `${t("ベース")}: ${activeName}`}
          </span>
        </div>
        {bundledActive && (
          <p className="dim small" style={{ margin: 0 }}>
            {t("同梱テーマの色や CSS を変更すると、コピーが「保存済み」テーマとして作られます。")}
          </p>
        )}
        {editingPreset && (
          <p className="dim small" style={{ margin: 0 }}>
            {t("色を変更すると、現在のテーマをベースにした「カスタム」テーマとして即座に反映されます。")}
          </p>
        )}

        <div className="theme-preview" style={previewStyle} data-preview-tone={previewTone}>
          <div className="theme-pv-head">
            <span className="theme-pv-brand">
              <span className="theme-pv-logo">A</span>
              <strong>AURQIS</strong>
            </span>
            <span className="theme-pv-status">
              <span className="theme-pv-dot ok" />
              <span className="theme-pv-dot err" />
            </span>
          </div>
          <div className="theme-pv-body">
            <div className="bubble agent-b">{t("エージェントの返答プレビュー")}</div>
            <div className="bubble user-b">{t("ユーザーのメッセージ")}</div>
            <div className="theme-pv-actions">
              <button type="button" className="mini" tabIndex={-1}>{t("返信")}</button>
              <button type="button" className="send" tabIndex={-1}>{t("送信")}</button>
              <button type="button" className="pill-send" tabIndex={-1}>↑</button>
            </div>
          </div>
          <div className="theme-pv-term">
            <span className="theme-pv-term-prompt">$</span> npm run build — ok
          </div>
        </div>

        <div className="pref-row">
          <span className="dim small">{t("ベースから読み込む")}</span>
          <select value={basePreset} onChange={(e) => setBasePreset(e.target.value)}>
            {THEMES.map((th) => (
              <option key={th.id} value={th.id}>
                {t(th.label)}
              </option>
            ))}
          </select>
          <button type="button" className="mini" onClick={handleApplyBase}>
            {t("読み込む")}
          </button>
        </div>

        {COLOR_GROUPS.map((group) => (
          <div key={group.title} className="theme-color-group">
            <div className="theme-color-group-title">{t(group.title)}</div>
            <div className="theme-color-grid">
              {group.items.map((item) => {
                const val = activeColors[item.key];
                const hexText = hexDrafts[item.key] ?? val;
                return (
                  <div key={item.key} className="theme-color-item">
                    <span className="dim small theme-color-label">{t(item.label)}</span>
                    <div className="theme-color-controls">
                      <input
                        type="color"
                        className="theme-color-picker"
                        aria-label={t(item.label)}
                        value={val}
                        onChange={(e) => {
                          setHexDrafts((prev) => {
                            if (!(item.key in prev)) return prev;
                            const next = { ...prev };
                            delete next[item.key];
                            return next;
                          });
                          onUpdateColor(item.key, e.target.value);
                        }}
                      />
                      <input
                        type="text"
                        className="theme-hex-input mono"
                        aria-label={`${t(item.label)} HEX`}
                        value={hexText}
                        maxLength={7}
                        spellCheck={false}
                        onChange={(e) => handleHexChange(item.key, e.target.value)}
                        onBlur={() => handleHexBlur(item.key)}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ))}

        <div className="theme-custom-sep" />

        <div className="pref-row">
          <span className="dim small">{t("名前を付けて保存")}</span>
          <input
            type="text"
            value={saveName}
            placeholder={t("例: My Dark Theme")}
            onChange={(e) => setSaveName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && saveName.trim()) {
                onSaveNamedTheme(saveName.trim(), activeColors);
                setSaveName("");
              }
            }}
          />
          <button
            type="button"
            className="mini"
            disabled={!saveName.trim()}
            onClick={() => {
              if (!saveName.trim()) return;
              onSaveNamedTheme(saveName.trim(), activeColors);
              setSaveName("");
            }}
          >
            {t("保存")}
          </button>
        </div>

        <div className="theme-custom-actions">
          <button type="button" className="mini" onClick={handleCopyJson}>
            {copied ? t("コピーしました") : t("JSONをコピー")}
          </button>
          <button
            type="button"
            className="mini"
            onClick={() => {
              setImportOpen((v) => !v);
              setImportError("");
            }}
          >
            {t("JSONから読み込み")}
          </button>
          <button
            type="button"
            className="mini"
            onClick={() => {
              const resetBase = THEME_PRESETS[basePreset] ?? THEME_PRESETS.dark;
              setHexDrafts({});
              onApplyCustomColors({ ...resetBase });
            }}
          >
            {t("初期値に戻す")}
          </button>
        </div>

        {importOpen && (
          <div className="theme-import-box">
            <textarea
              rows={5}
              className="mono"
              value={importText}
              placeholder={t("コピーしたテーマ JSON をここに貼り付けてください")}
              onChange={(e) => {
                setImportText(e.target.value);
                if (importError) setImportError("");
              }}
            />
            {importError && <p className="warn-text small" style={{ margin: 0 }}>{importError}</p>}
            <div className="theme-custom-actions">
              <button
                type="button"
                className="mini"
                disabled={!importText.trim()}
                onClick={handleImport}
              >
                {t("読み込んで適用")}
              </button>
              <button
                type="button"
                className="mini"
                onClick={() => {
                  setImportOpen(false);
                  setImportError("");
                }}
              >
                {t("キャンセル")}
              </button>
            </div>
          </div>
        )}
      </div>

      <label className="adapter-sec-label">{t("カスタム CSS")}</label>
      <div className="theme-custom-box">
        <p className="dim small" style={{ margin: 0 }}>
          {t("吹き出しやボタンの形などを CSS で自由に変更できます。入力するとすぐに反映され、テーマと一緒に保存されます。")}
        </p>
        {editingPreset && (
          <p className="dim small" style={{ margin: 0 }}>
            {t("この CSS は「カスタム」テーマのものです。編集すると現在の配色を引き継いで「カスタム」に切り替わります。")}
          </p>
        )}
        <label className="setting-row">
          <input type="checkbox" checked={!ui.customCssOff} onChange={(e) => onToggleCss(e.target.checked)} />
          <span>{t("カスタム CSS を適用する")}</span>
        </label>
        <p className="dim small" style={{ margin: 0 }}>
          {t("画面が崩れて操作できないときは Ctrl+Alt+Shift+U（Mac は ⌘+Option+Shift+U）で無効にできます。")}
        </p>
        <div className="theme-custom-actions">
          <span className="dim small">{t("ひな形を追加")}</span>
          {CSS_SNIPPETS.map((snippet) => (
            <button key={snippet.label} type="button" className="mini theme-snippet" onClick={() => appendSnippet(snippet.css)}>
              {t(snippet.label)}
            </button>
          ))}
        </div>
        <textarea
          className="mono theme-css-editor"
          aria-label={t("カスタム CSS")}
          value={cssText}
          maxLength={MAX_THEME_CSS_LENGTH}
          spellCheck={false}
          placeholder={".bubble { border-radius: 0; }"}
          onChange={(e) => onUpdateCss(e.target.value)}
        />
        {cssProblem && (
          <p className="warn-text small" style={{ margin: 0 }}>
            {cssProblem === "too_long"
              ? t("CSS が長すぎるため適用していません。")
              : `${t("外部読み込みにつながる記述があるため適用していません（data: の URL は使えます）")}: ${cssProblem}`}
          </p>
        )}
        <details className="dim small">
          <summary>{t("主なクラス名")}</summary>
          <div className="theme-class-list mono">
            .bubble .agent-b .user-b .send .pill-send .mini .new-chat .ap-actions .modal-actions .composer-box .composer.pill .left .right .tab .modal .approval-card .changes-card
          </div>
          <p>{t("配色の変数（--accent など）を CSS から上書きする場合は !important を付けてください。")}</p>
        </details>
      </div>
    </>
  );
}
