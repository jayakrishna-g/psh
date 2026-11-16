import { useSyncExternalStore } from 'react';

export function subscribeNetwork(notify: () => void, target: EventTarget = window): () => void {
  target.addEventListener('online', notify);
  target.addEventListener('offline', notify);
  return () => {
    target.removeEventListener('online', notify);
    target.removeEventListener('offline', notify);
  };
}

export function networkWaitingLabel(online: boolean, active: boolean): string | undefined {
  return active && !online ? 'Waiting for network…' : undefined;
}

// A local UI signal, not a global Runtime admission gate. Remote work may
// continue while this desktop is offline; no tool or model request is cancelled.
export function useNetworkOnline(): boolean {
  return useSyncExternalStore(subscribeNetwork, () => navigator.onLine, () => true);
}
