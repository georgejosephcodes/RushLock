import { createStore } from './store';

export type ToastTone = 'info' | 'ok' | 'warn' | 'bad';

export type Toast = {
  id: number;
  message: string;
  tone: ToastTone;
};

const MAX_TOASTS = 4;
const DEFAULT_MS = 4500;
let nextId = 1;

export const toasts = createStore<Toast[]>([]);
const timers = new Map<number, ReturnType<typeof setTimeout>>();

export function dismissToast(id: number) {
  const timer = timers.get(id);
  if (timer) {
    clearTimeout(timer);
    timers.delete(id);
  }
  const current = toasts.get();
  if (current.some((toast) => toast.id === id)) {
    toasts.set(current.filter((toast) => toast.id !== id));
  }
}

export function notify(message: string, tone: ToastTone = 'info', durationMs = DEFAULT_MS): number {
  const id = nextId++;
  const next = [...toasts.get(), { id, message, tone }].slice(-MAX_TOASTS);
  toasts.set(next);
  if (durationMs > 0) {
    timers.set(
      id,
      setTimeout(() => dismissToast(id), durationMs),
    );
  }
  return id;
}

