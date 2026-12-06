import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { countChatArrivals, observeChatScroll } from "../chat-scroll";
import { t } from "../i18n";
import type { Msg } from "../types";

interface Props {
  children: ReactNode;
  messages: Msg[] | null;
  dashboard: boolean;
  terminalHeight: number;
}

export function ChatMessageList({ children, messages, dashboard, terminalHeight }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const scroll = useRef<ReturnType<typeof observeChatScroll> | null>(null);
  const [atLatest, setAtLatest] = useState(true);
  const [unseen, setUnseen] = useState(0);
  const previousMessages = useRef(messages);
  const isChat = messages !== null;

  useLayoutEffect(() => {
    if (!viewport.current || !content.current) return;
    const tracker = observeChatScroll(viewport.current, content.current, following => {
      setAtLatest(following);
      if (following) setUnseen(0);
    });
    scroll.current = tracker;
    return () => {
      tracker.disconnect();
      scroll.current = null;
    };
  }, [isChat]);

  useLayoutEffect(() => {
    const previous = previousMessages.current;
    previousMessages.current = messages;
    if (!previous || !messages || !scroll.current || scroll.current.following) return;
    const arrivals = countChatArrivals(previous, messages);
    if (arrivals) setUnseen(n => n + arrivals);
  }, [messages]);

  return <>
    <div className={dashboard ? "messages" : "messages chat-col"} ref={viewport}
      data-following={isChat && atLatest ? "true" : undefined}>
      {isChat ? <div className="message-list-content" ref={content}>{children}</div> : children}
    </div>
    {isChat && !atLatest && <button className="jump-latest" style={{ bottom: terminalHeight + 84 }} onClick={() => scroll.current?.jumpToLatest()}>
      {t("↓ 最新へ")}{unseen > 0 ? ` (${t("新着")} ${unseen})` : ""}
    </button>}
  </>;
}
