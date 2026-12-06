import { useEffect, useEffectEvent, useRef, useState } from "react";
import { explicitUrl, newTabFileChoice, projectQueryPath, webDestination } from "../new-tab-files";
import { ALL_RIGHT_TABS, rightTabLabel } from "../helpers";
import { t } from "../i18n";
import { searchProjectFiles } from "../project-files";
import type { RightTabKind, UiState } from "../types";
import { normalizeSearchText, searchQuickOpen } from "./QuickOpenData";
import { RightTabIco } from "./Icons";

interface Props {
  ui: UiState;
  tabs: RightTabKind[];
  root: string;
  peerId: string | null;
  openTab: (tab: RightTabKind) => void;
  openUrl: (url: string) => void;
  openFile: (path: string) => void;
}

export function NewRightTab({ui, tabs, root, peerId, openTab, openUrl, openFile}: Props) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{key: string; files: string[]; error?: string}>();
  const text = query.trim();
  const pathQuery = projectQueryPath(text);
  const lookup = JSON.stringify([peerId, root, pathQuery]);
  const waiting = useRef<string | null>(null);
  const searchable = Boolean(root && pathQuery && !explicitUrl(text));
  const finishLookup = useEffectEvent((key: string, files: string[], error?: string) => {
    if (key !== lookup) return;
    setFound({key, files, error});
    if (waiting.current === key) {
      waiting.current = null;
      if (!error) select(files);
    }
  });
  useEffect(() => {
    if (!searchable) return;
    let current = true;
    const timer = window.setTimeout(() => {
      searchProjectFiles(peerId, root, pathQuery)
        .then(files => { if (current) finishLookup(lookup,files); })
        .catch(error => { if (current) finishLookup(lookup,[],String(error)); });
    }, 160);
    return () => { current = false; clearTimeout(timer); };
  }, [peerId, root, pathQuery, lookup, searchable]);
  const panels = Array.from(new Set([...tabs.filter(tab => !tab.startsWith("newtab:")), ...ALL_RIGHT_TABS]));
  const matches = searchQuickOpen(panels.map(tab => {
    const name = rightTabLabel(tab, ui.browserTabs, ui);
    const detail = tab.startsWith("file:") ? ui.fileTabs?.[tab.slice(5)]?.path : tab.startsWith("browser:") ? ui.browserTabs?.[tab.slice(8)]?.url : "";
    return {tab, name, titleKey: normalizeSearchText(name), searchKey: normalizeSearchText([name, detail, tab].join(" "))};
  }), query);
  const url = webDestination(query);
  const files = found?.key === lookup ? found.files : [];
  function select(results?: string[], error?: string) {
    if (!text) return;
    if (matches[0]?.titleKey === normalizeSearchText(text)) { openTab(matches[0].tab); return; }
    const choice = newTabFileChoice(text,searchable,results,Boolean(error));
    if (choice.kind === "wait") { waiting.current = lookup; return; }
    if (choice.kind === "file") { openFile(choice.path); return; }
    if (choice.kind === "keep") return;
    if (url && ALL_RIGHT_TABS.includes("browser")) openUrl(url);
    else if (matches[0]) openTab(matches[0].tab);
    else if (results?.[0]) openFile(results[0]);
  }
  return <section className="right-launcher" onKeyDown={e => {
      if (e.nativeEvent.isComposing || !["ArrowDown", "ArrowUp"].includes(e.key)) return;
      const choices = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("input, button"));
      const index = choices.indexOf(e.target as HTMLElement);
      choices[(index + (e.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length]?.focus();
      e.preventDefault();
    }} aria-label={t("新しいタブ")}>
    <form onSubmit={event => {
      event.preventDefault();
      const result = found?.key === lookup ? found : undefined;
      select(result?.files,result?.error);
    }}>
      <input autoFocus type="search" value={query} onChange={e => { waiting.current = null; setQuery(e.target.value); }}
        placeholder={t("タブ・ファイルを検索、または URL を入力")} aria-label={t("タブ・ファイルを検索、または URL を入力")}/>
    </form>
    {query && url && ALL_RIGHT_TABS.includes("browser") && <button className="launcher-result" onClick={() => { waiting.current = null; openUrl(url); }}>
      <RightTabIco kind="browser"/>{t("ブラウザで開く")} · {query}</button>}
    <div className="launcher-panels">{matches.map(({tab, name}) =>
      <button key={tab} type="button" onClick={() => { waiting.current = null; openTab(tab); }} title={name}>
        <RightTabIco kind={tab}/><span>{name}</span>
      </button>)}</div>
    {files.map(path => <button className="launcher-result" key={path} onClick={() => openFile(path)}>
      <RightTabIco kind={/\.md$/i.test(path) ? "artifacts" : "project-files"}/>{path}</button>)}
    {found?.key === lookup && !found.error && !found.files.length && !matches.length && <p role="status">{t("該当するファイルがありません")}</p>}
    {found?.key === lookup && found.error && <p role="status">{found.error}</p>}
  </section>;
}
