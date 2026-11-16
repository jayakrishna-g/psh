import { useSyncExternalStore, type ReactNode } from 'react';

export type NotificationTone = 'success' | 'info' | 'warning' | 'danger';

export type NotificationToastAction = {
  label: ReactNode;
  onClick: () => void | Promise<void>;
};

export type NotificationToastOptions = {
  id?: string | number;
  description?: ReactNode;
  action?: NotificationToastAction;
  duration?: number;
  dismissible?: boolean;
};

export type PublishedNotificationToast = {
  id: string | number;
  sequence: number;
  tone: NotificationTone;
  message: ReactNode;
  options: NotificationToastOptions;
};

const listeners = new Set<() => void>();
let sequence = 0;
let snapshot: PublishedNotificationToast[] = [];

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): PublishedNotificationToast[] {
  return snapshot;
}

export function publishToast(
  tone: NotificationTone,
  message: ReactNode,
  options: NotificationToastOptions = {},
): string | number {
  const id = options.id ?? `notification:${Date.now()}:${sequence + 1}`;
  const next: PublishedNotificationToast = {
    id,
    sequence: ++sequence,
    tone,
    message,
    options: { ...options, id },
  };
  snapshot = [...snapshot.filter((toast) => toast.id !== id), next].slice(-50);
  emit();
  return id;
}

export function markToastRendered(id: string | number, sequenceNumber: number): void {
  const next = snapshot.filter((toast) => !(toast.id === id && toast.sequence === sequenceNumber));
  if (next === snapshot || next.length === snapshot.length) return;
  snapshot = next;
  emit();
}

export function usePublishedNotificationToasts(): PublishedNotificationToast[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
