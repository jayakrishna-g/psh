import { useEffect, useSyncExternalStore } from 'react';
import {
  getElectronAPI,
  type SshBootstrapPhase,
  type SshHostStateChanged,
} from '@/lib/rpc';

export type RemoteHostConnectionProgress = {
  phase: SshBootstrapPhase | 'connecting';
  message: string | null;
  attempts: number;
  updatedAt: number;
};

type ProgressSnapshot = Readonly<Record<string, RemoteHostConnectionProgress | undefined>>;

let snapshot: ProgressSnapshot = Object.freeze({});
let subscribed = false;
const listeners = new Set<() => void>();

function publish(next: ProgressSnapshot): void {
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function setHostProgress(hostId: string, progress: RemoteHostConnectionProgress): void {
  publish(Object.freeze({ ...snapshot, [hostId]: progress }));
}

function clearHostProgress(hostId: string): void {
  if (!snapshot[hostId]) return;
  const next = { ...snapshot };
  delete next[hostId];
  publish(Object.freeze(next));
}

function receiveHostState(state: SshHostStateChanged): void {
  if (state.status !== 'connecting') {
    clearHostProgress(state.hostId);
    return;
  }

  const current = snapshot[state.hostId];
  const sameAttempt = current && (state.attempts === 0 || current.attempts === state.attempts);
  setHostProgress(state.hostId, {
    phase: sameAttempt ? current.phase : 'connecting',
    message: sameAttempt ? current.message : null,
    attempts: state.attempts,
    updatedAt: Date.now(),
  });
}

function ensureSubscribed(): void {
  if (subscribed) return;
  subscribed = true;
  const api = getElectronAPI();
  api.onSshBootstrapProgress((progress) => {
    const current = snapshot[progress.hostId];
    setHostProgress(progress.hostId, {
      phase: progress.phase,
      message: progress.message,
      attempts: current?.attempts ?? 0,
      updatedAt: Date.now(),
    });
  });
  api.onSshHostStateChanged(receiveHostState);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useRemoteHostConnectionProgress(
  hostId: string | null | undefined,
): RemoteHostConnectionProgress | null {
  useEffect(ensureSubscribed, []);
  return useSyncExternalStore(
    subscribe,
    () => (hostId ? snapshot[hostId] ?? null : null),
    () => null,
  );
}
