import { isFailureNote } from "../stored-text";
import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { notifyChanges, busyChatIds, type NotifySnapshot } from "../desktop-notify";
import { pendingLabel } from "../helpers";
import { t } from "../i18n";
import type { ChatThread, Msg, UiState } from "../types";

// An agent-to-agent handoff leaves the thread idle for a moment; only a thread
// that stays idle this long counts as finished.
const SETTLE_MS = 2500;

export function useDesktopNotifications(ui: UiState, pendingByChat: Map<string, Msg[]>, busy: Record<string, boolean>) {
  const uiRef = useRef(ui);
  uiRef.current = ui;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const previous = useRef<NotifySnapshot | null>(null);
  const timers = useRef(new Map<string, number>());

  useEffect(() => {
    const next: NotifySnapshot = {
      pending: new Map([...pendingByChat].map(([chatId, msgs]) => [chatId, msgs.map((m) => m.id)])),
      busyChats: busyChatIds(busy),
    };
    const prev = previous.current;
    previous.current = next;
    // Cards restored from the last run are not news.
    if (!prev) return;
    // Phones choose for themselves which of the two kinds they want.
    const send = (kind: "waiting" | "finished", chat: ChatThread, body: string) => {
      const title = chat.title || "AURQIS";
      const wanted = kind === "waiting" ? uiRef.current.notifyWaiting : uiRef.current.notifyFinished;
      if (wanted !== false) void invoke("notify_desktop", { title, body }).catch(() => undefined);
      void invoke("peer_host_notify_devices", { kind, chatId: chat.id, title, body }).catch(() => undefined);
    };
    const chatOf = (id: string) => uiRef.current.chats.find((c) => c.id === id);
    const { waiting, finished } = notifyChanges(prev, next);
    for (const { chatId, messageId } of waiting) {
      const chat = chatOf(chatId);
      const msg = pendingByChat.get(chatId)?.find((m) => m.id === messageId);
      if (chat && msg) send("waiting", chat, pendingLabel(msg));
    }
    for (const chatId of finished) {
      window.clearTimeout(timers.current.get(chatId));
      timers.current.set(chatId, window.setTimeout(() => {
        timers.current.delete(chatId);
        const chat = chatOf(chatId);
        if (!chat || busyChatIds(busyRef.current).has(chatId)) return;
        // The waiting card already announced this stop.
        if (previous.current?.pending.has(chatId)) return;
        const last = uiRef.current.messages.findLast((m) => m.chatId === chatId && m.kind !== "activity");
        const failed = isFailureNote(last);
        send("finished", chat, failed ? t("エラーで停止しました") : t("応答が完了しました"));
      }, SETTLE_MS));
    }
  }, [pendingByChat, busy]);

  useEffect(() => () => { for (const id of timers.current.values()) window.clearTimeout(id); }, []);
}
