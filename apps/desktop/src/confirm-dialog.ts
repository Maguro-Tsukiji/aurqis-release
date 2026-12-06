export interface ConfirmOptions {
  message: string;
  title?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export type ConfirmInput = string | ConfirmOptions;

export interface ConfirmRequest extends ConfirmOptions {
  id: number;
}

interface PendingConfirm {
  request: ConfirmRequest;
  resolve: (accepted: boolean) => void;
}

export interface ConfirmController {
  /** Enqueue a confirmation request and resolve with the user's decision. */
  confirm: (input: ConfirmInput) => Promise<boolean>;
  /** Resolve the currently active request (optionally guarded by expectedId). */
  resolveCurrent: (accepted: boolean, expectedId?: number) => boolean;
  /** Cancel all pending requests (active and queued) with false, e.g. on unmount. */
  cancelAll: () => number;
  /** Return the active request object (stable reference while active). */
  getCurrent: () => ConfirmRequest | null;
  /** Return total number of active + queued requests. */
  getPendingCount: () => number;
  /** Subscribe to queue state changes. */
  subscribe: (listener: () => void) => () => void;
}

function normalizeConfirmInput(input: ConfirmInput): ConfirmOptions {
  return typeof input === "string" ? { message: input } : { ...input };
}

/**
 * Create an isolated FIFO confirmation queue controller whose Promises never
 * get dropped or left dangling across concurrent triggers or unmount cleanup.
 */
export function createConfirmController(): ConfirmController {
  const queue: PendingConfirm[] = [];
  const listeners = new Set<() => void>();
  let nextId = 1;

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    confirm(input: ConfirmInput): Promise<boolean> {
      const request: ConfirmRequest = {
        ...normalizeConfirmInput(input),
        id: nextId++,
      };
      return new Promise<boolean>((resolve) => {
        queue.push({ request, resolve });
        notify();
      });
    },

    resolveCurrent(accepted: boolean, expectedId?: number): boolean {
      const head = queue[0];
      if (!head) return false;
      if (expectedId !== undefined && head.request.id !== expectedId) {
        return false;
      }
      queue.shift();
      notify();
      head.resolve(accepted);
      return true;
    },

    cancelAll(): number {
      if (queue.length === 0) return 0;
      const pending = queue.splice(0, queue.length);
      notify();
      for (const entry of pending) {
        entry.resolve(false);
      }
      return pending.length;
    },

    getCurrent(): ConfirmRequest | null {
      return queue[0]?.request ?? null;
    },

    getPendingCount(): number {
      return queue.length;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const confirmController = createConfirmController();

/**
 * Show an in-app confirmation modal and resolve to true if confirmed, or false
 * if cancelled via button, Escape, backdrop click, or unmount cleanup.
 */
export function confirm(input: ConfirmInput): Promise<boolean> {
  return confirmController.confirm(input);
}
