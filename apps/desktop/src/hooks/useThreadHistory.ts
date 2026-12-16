import type React from "react";
import { invoke } from "@tauri-apps/api/core";
import { confirm } from "../confirm-dialog";
import { openContextMenu } from "../context-menu";
import { nowTime, uid } from "../helpers";
import { dateLocale, t, tf } from "../i18n";
import { checkpointBefore, forkMessages, type Checkpoint } from "../thread-history";
import { showToast } from "../toast";
import type { ChatThread, Msg, UiState } from "../types";

const FILES_SHOWN = 12;

export interface UseThreadHistoryParams {
  stateRef: React.MutableRefObject<UiState>;
  commitUi: (updater: (prev: UiState) => UiState) => UiState;
  openLocalChat: (prev: UiState, chatId: string) => UiState;
  showWorkspace: () => void;
  offerChangeCard: (chatId: string, agentId: string, sessionId: string) => Promise<void>;
  insertIntoComposer: (text: string) => void;
}

/** Undo a turn's file changes, and branch a conversation. */
export function useThreadHistory({ stateRef, commitUi, openLocalChat, showWorkspace, offerChangeCard, insertIntoComposer }: UseThreadHistoryParams) {
  const checkpointsOf = (sessionId: string) => invoke<Checkpoint[]>("worktree_checkpoints", { sessionId });

  async function restore(m: Msg, sessionId: string, checkpoint: Checkpoint) {
    const files = await invoke<string[]>("worktree_checkpoint_changes", { sessionId, id: checkpoint.id });
    if (!files.length) {
      showToast(t("ファイルはその時点から変わっていません"));
      return;
    }
    const time = nowTime(checkpoint.id);
    const shown = files.slice(0, FILES_SHOWN).join("\n") + (files.length > FILES_SHOWN ? `\n${tf("…ほか {n} 件", { n: files.length - FILES_SHOWN })}` : "");
    const ok = await confirm({
      title: t("ファイルを戻す"),
      message: `${tf("{time} の状態に戻します。次の {n} 件が変わります。", { time, n: files.length })}\n\n${shown}\n\n${t("今の状態も記録するので、あとで取り消せます。会話は戻りません。")}`,
      confirmLabel: t("戻す"),
    });
    if (!ok) return;
    await invoke("worktree_restore", { sessionId, id: checkpoint.id });
    const note: Msg = { id: uid("m"), chatId: m.chatId, kind: "system", ts: Date.now(),
      text: tf("ファイルを {time} の状態に戻しました。取り消すには、変更カードの「巻き戻す」で「復元前」を選びます。", { time }) };
    commitUi((prev) => ({ ...prev, messages: [...prev.messages, note] }));
    // The agent still remembers its own edits, so the next message has to say they are gone.
    if (stateRef.current.activeChatId === m.chatId) insertIntoComposer(tf("（作業ツリーのファイルを {time} 時点の状態に戻しました。今のファイルを読み直してから続けてください）", { time }));
    if (m.agentId) await offerChangeCard(m.chatId, m.agentId, sessionId);
  }

  const report = (work: Promise<void>) => void work.catch((error) => showToast(String(error), "error"));

  const restoreBefore = (m: Msg) => report((async () => {
    if (!m.sessionId) return;
    const checkpoint = checkpointBefore(await checkpointsOf(m.sessionId), m.ts);
    if (checkpoint) await restore(m, m.sessionId, checkpoint);
    else showToast(t("この返信より前の記録がありません"));
  })());

  const pickCheckpoint = (m: Msg, x: number, y: number) => report((async () => {
    const sessionId = m.changes?.sessionId;
    if (!sessionId) return;
    const checkpoints = await checkpointsOf(sessionId);
    if (!checkpoints.length) {
      showToast(t("戻せる時点の記録がありません"));
      return;
    }
    openContextMenu(x, y, checkpoints.slice(-10).reverse().map((checkpoint) => ({
      id: `checkpoint-${checkpoint.id}`,
      label: tf(checkpoint.kind === "restore" ? "{time} 復元前の状態" : "{time} 応答を始める前の状態", { time: new Date(checkpoint.id).toLocaleTimeString(dateLocale()) }),
      onSelect: () => report(restore(m, sessionId, checkpoint)),
    })));
  })());

  const forkThread = (m: Msg) => {
    const source = stateRef.current.chats.find((c) => c.id === m.chatId);
    if (!source) return;
    const chat: ChatThread = {
      ...source,
      id: uid("c"),
      title: tf("{title}（分岐）", { title: source.title }),
      // An agent has one direct chat, so its fork becomes a thread with only that agent.
      dmAgent: null,
      ...(source.dmAgent ? { participants: [source.dmAgent] } : {}),
      sessions: {},
      createdAt: Date.now(),
      pinned: false,
      archived: false,
      awaitingDecision: null,
      pendingReviews: undefined,
    };
    const note: Msg = { id: uid("m"), chatId: chat.id, kind: "system", ts: Date.now(),
      text: tf("「{title}」から分岐しました。会話だけを引き継ぎ、マージしていないファイルの変更は含みません。", { title: source.title }) };
    const posts = [...forkMessages(stateRef.current.messages, { chatId: m.chatId, untilId: m.id }, chat.id, () => uid("m")), note];
    showWorkspace();
    commitUi((prev) => openLocalChat({ ...prev, chats: [chat, ...prev.chats], messages: [...prev.messages, ...posts] }, chat.id));
  };

  return { restoreBefore, pickCheckpoint, forkThread };
}
