import { useState } from "react";
import { MIN_INTERVAL_MINUTES, nextRunAt, scheduleError, type Automation, type AutomationSchedule } from "../automations";
import { confirm } from "../confirm-dialog";
import { uid } from "../helpers";
import { currentLang, dateLocale, t, tf } from "../i18n";
import type { AdapterInfo, UiState } from "../types";

const RESULT_LABELS = {
  started: "開始しました",
  missed: "アプリが動いていなかったため見送りました",
  busy: "前回の実行が続いていたため見送りました",
  unavailable: "エージェントかプロジェクトが使えないため見送りました",
};

const dayName = (day: number) => new Date(2026, 1, 1 + day).toLocaleDateString(dateLocale(), { weekday: "short" }); // 2026-02-01 is a Sunday
const when = (ts: number) => new Date(ts).toLocaleString(dateLocale(), { month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });

function scheduleLabel(schedule: AutomationSchedule): string {
  if (schedule.kind === "interval") return tf("{n} 分ごと", { n: schedule.minutes });
  const days = schedule.days.length ? schedule.days.map(dayName).join(currentLang() === "en" ? ", " : "・") : t("毎日");
  return `${days} ${schedule.time}`;
}

type Draft = Pick<Automation, "name" | "prompt" | "projectId" | "agentId" | "schedule"> & { id?: string };

export function AutomationSettings({ ui, setUi, agents, agentName, onRun, onOpenThread }: {
  ui: UiState;
  setUi: React.Dispatch<React.SetStateAction<UiState>>;
  agents: AdapterInfo[];
  agentName: (id: string) => string;
  onRun: (automation: Automation) => string | undefined;
  onOpenThread: (chatId: string) => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const list = ui.automations ?? [];
  const projects = ui.projects.filter((p) => !p.archived);
  const patch = (next: Partial<Draft>) => setDraft((prev) => prev && { ...prev, ...next });
  const error = draft && scheduleError(draft.schedule);
  const ready = draft && !error && draft.name.trim() && draft.prompt.trim() && draft.agentId;

  function save() {
    if (!draft || !ready) return;
    const { id, ...fields } = draft;
    const values = { ...fields, name: fields.name.trim(), nextAt: nextRunAt(fields.schedule, Date.now()) };
    setUi((prev) => ({
      ...prev,
      automations: id
        ? prev.automations?.map((a) => (a.id === id ? { ...a, ...values } : a))
        : [...(prev.automations ?? []), { id: uid("auto"), enabled: true, ...values }],
    }));
    setDraft(null);
  }

  async function remove(automation: Automation) {
    const ok = await confirm({ title: t("定期実行を削除"), message: tf("「{name}」を削除しますか？（作成済みのスレッドは残ります）", { name: automation.name }), confirmLabel: t("削除する"), danger: true });
    if (ok) setUi((prev) => ({ ...prev, automations: prev.automations?.filter((a) => a.id !== automation.id) }));
  }

  return <>
    <p className="dim small">{t("決まった時刻に、新しいスレッドでエージェントへ指示を送ります。AURQIS が起動している間だけ動き、起動していなかった回は見送ります。承認の要否は、そのエージェントの設定に従います。")}</p>
    {!list.length && !draft && <p className="dim">{t("定期実行はまだありません")}</p>}
    {list.map((a) => <div key={a.id} className="auto-item">
      <label className="setting-row">
        <input type="checkbox" checked={a.enabled} onChange={(e) => {
          const enabled = e.target.checked;
          setUi((prev) => ({ ...prev, automations: prev.automations?.map((x) => (x.id === a.id ? { ...x, enabled, nextAt: nextRunAt(x.schedule, Date.now()) } : x)) }));
        }} />
        <b>{a.name}</b>
      </label>
      <p className="dim small">
        {scheduleLabel(a.schedule)} · {agentName(a.agentId)} · {ui.projects.find((p) => p.id === a.projectId)?.name ?? t("プロジェクトなし")}
        {a.enabled && ` · ${tf("次回 {time}", { time: when(a.nextAt) })}`}
      </p>
      {a.lastAt && a.lastResult && <p className="dim small">{tf("前回 {time}", { time: when(a.lastAt) })}: {t(RESULT_LABELS[a.lastResult])}</p>}
      <div className="auto-actions">
        <button className="mini" onClick={() => { const chatId = onRun(a); if (chatId) onOpenThread(chatId); }}>{t("今すぐ実行")}</button>
        {a.lastChatId && ui.chats.some((c) => c.id === a.lastChatId) && <button className="mini" onClick={() => onOpenThread(a.lastChatId!)}>{t("前回のスレッドを開く")}</button>}
        <button className="mini" onClick={() => setDraft({ ...a })}>{t("編集")}</button>
        <button className="mini" onClick={() => void remove(a)}>{t("削除")}</button>
      </div>
    </div>)}
    {draft ? <form className="auto-form" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <label htmlFor="auto-name">{t("名前")}</label>
      <input id="auto-name" autoFocus value={draft.name} onChange={(e) => patch({ name: e.target.value })} />
      <label htmlFor="auto-prompt">{t("エージェントへの指示")}</label>
      <textarea id="auto-prompt" rows={4} value={draft.prompt} onChange={(e) => patch({ prompt: e.target.value })} />
      <label htmlFor="auto-agent">{t("エージェント")}</label>
      <select id="auto-agent" value={draft.agentId} onChange={(e) => patch({ agentId: e.target.value })}>
        {agents.map((a) => <option key={a.id} value={a.id}>{agentName(a.id)}</option>)}
      </select>
      <label htmlFor="auto-project">{t("プロジェクト")}</label>
      <select id="auto-project" value={draft.projectId ?? ""} onChange={(e) => patch({ projectId: e.target.value || null })}>
        <option value="">{t("プロジェクトなし")}</option>
        {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <label htmlFor="auto-kind">{t("実行するとき")}</label>
      <div className="auto-schedule">
        <select id="auto-kind" value={draft.schedule.kind} onChange={(e) => patch({ schedule: e.target.value === "interval" ? { kind: "interval", minutes: 60 } : { kind: "weekly", time: "09:00", days: [] } })}>
          <option value="weekly">{t("時刻を指定")}</option>
          <option value="interval">{t("一定の間隔")}</option>
        </select>
        {draft.schedule.kind === "interval"
          ? <label><input type="number" min={MIN_INTERVAL_MINUTES} value={Number.isFinite(draft.schedule.minutes) ? draft.schedule.minutes : ""}
              onChange={(e) => patch({ schedule: { kind: "interval", minutes: e.target.valueAsNumber } })} /> {t("分ごと")}</label>
          : <input type="time" aria-label={t("時刻")} value={draft.schedule.time} onChange={(e) => patch({ schedule: { kind: "weekly", time: e.target.value, days: draft.schedule.kind === "weekly" ? draft.schedule.days : [] } })} />}
      </div>
      {draft.schedule.kind === "weekly" && (({ time, days }) => <div className="auto-days" role="group" aria-label={t("曜日（選ばなければ毎日）")}>
        {[1, 2, 3, 4, 5, 6, 0].map((day) => <button key={day} type="button" className="mini" aria-pressed={days.includes(day)}
          onClick={() => patch({ schedule: { kind: "weekly", time, days: days.includes(day) ? days.filter((d) => d !== day) : [...days, day].sort() } })}>{dayName(day)}</button>)}
        <span className="dim small">{t("曜日（選ばなければ毎日）")}</span>
      </div>)(draft.schedule)}
      {error && <p className="small" role="alert">{error === "interval" ? tf("{n} 分以上で指定してください", { n: MIN_INTERVAL_MINUTES }) : t("時刻を入力してください")}</p>}
      <div className="auto-actions">
        <button type="button" className="mini" onClick={() => setDraft(null)}>{t("キャンセル")}</button>
        <button type="submit" className="mini on" disabled={!ready}>{t("保存")}</button>
      </div>
    </form> : <button className="mini" disabled={!agents.length} onClick={() => setDraft({
      name: "", prompt: "", projectId: projects[0]?.id ?? null, agentId: agents.find((a) => a.id === ui.defaultAgent)?.id ?? agents[0]?.id ?? "",
      schedule: { kind: "weekly", time: "09:00", days: [] },
    })}>{t("＋ 定期実行を追加")}</button>}
  </>;
}
