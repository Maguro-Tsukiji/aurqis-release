// "Scroll to this post" requests. The chat may still have to open, so a request
// stays pending until the message list that contains the post picks it up.
let pending: string | null = null;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of [...listeners]) listener(); };

export const messageReveal = {
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  current: () => pending,
  request(messageId: string) { pending = messageId; emit(); },
  done(messageId: string) { if (pending === messageId) { pending = null; emit(); } },
};
