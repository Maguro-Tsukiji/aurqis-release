export type ToastTone = "info" | "error";

export interface ToastNotice {
  id: number;
  message: string;
  tone: ToastTone;
}

export interface ToastController {
  subscribe: (listener: () => void) => () => void;
  getCurrent: () => ToastNotice | null;
  show: (message: string, tone?: ToastTone, durationMs?: number) => number;
  dismiss: (expectedId?: number) => void;
  clear: () => void;
}

export function createToastController(): ToastController {
  let current: ToastNotice | null = null;
  let nextId = 1;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const dismiss = (expectedId?: number) => {
    if (!current) return;
    if (expectedId !== undefined && current.id !== expectedId) return;
    clearTimer();
    current = null;
    emit();
  };

  const show = (message: string, tone: ToastTone = "info", durationMs = 3600): number => {
    clearTimer();
    const id = nextId++;
    current = { id, message, tone };
    emit();
    if (durationMs > 0) {
      timer = setTimeout(() => {
        dismiss(id);
      }, durationMs);
    }
    return id;
  };

  const clear = () => {
    clearTimer();
    if (current) {
      current = null;
      emit();
    }
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getCurrent: () => current,
    show,
    dismiss,
    clear,
  };
}

export const toastController = createToastController();

export function showToast(message: string, tone: ToastTone = "info", durationMs = 3600): number {
  return toastController.show(message, tone, durationMs);
}
