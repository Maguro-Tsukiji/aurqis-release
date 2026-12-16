import type { Msg } from "./types";

export function countChatArrivals(previous: Msg[], current: Msg[]): number {
  if (current.at(-1)?.id === previous.at(-1)?.id) return 0;
  // A full snapshot can prepend history or trim old rows while appending new ones.
  const known = new Set(previous.map(m => m.id));
  let count = 0;
  for (let i = current.length - 1; i >= 0; i--) {
    const message = current[i];
    if (known.has(message.id)) break;
    if (message.kind !== "activity" || message.appView) count++;
  }
  return count;
}

export function observeChatScroll(viewport: HTMLElement, content: HTMLElement, onFollowing: (following: boolean) => void) {
  let following = true;
  let lastTop = viewport.scrollTop;

  function setFollowing(value: boolean) {
    if (following === value) return;
    following = value;
    onFollowing(value);
  }

  function onScroll() {
    if (!viewport.clientHeight) return;
    const top = viewport.scrollTop;
    const gap = viewport.scrollHeight - viewport.clientHeight - top;
    // Slow upward gestures must release the tail even on a fast stream. A
    // queued event at the old bottom after a layout change has no upward motion.
    if (gap <= 1) setFollowing(true);
    else if (top < lastTop) setFollowing(false);
    else if (top > lastTop && gap < 90) setFollowing(true);
    lastTop = top;
  }

  function followTail() {
    if (!following || !viewport.clientHeight) return;
    viewport.scrollTop = viewport.scrollHeight;
    lastTop = viewport.scrollTop;
  }

  // The viewport and its contents resize independently after React renders
  // (streamed Markdown, image decoding, composer growth, or reopening a pane).
  const observer = new ResizeObserver(followTail);
  observer.observe(viewport);
  observer.observe(content);
  viewport.addEventListener("scroll", onScroll);
  followTail();

  return {
    get following() { return following; },
    jumpToLatest() {
      setFollowing(true);
      lastTop = viewport.scrollTop;
      viewport.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" });
    },
    reveal(element: HTMLElement) {
      // Release the tail first, or a resize in the same frame would undo the jump.
      setFollowing(false);
      element.scrollIntoView({ block: "center" });
      lastTop = viewport.scrollTop;
    },
    disconnect() {
      observer.disconnect();
      viewport.removeEventListener("scroll", onScroll);
    },
  };
}
