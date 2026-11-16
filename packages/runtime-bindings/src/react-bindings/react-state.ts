import { useCallback, useSyncExternalStore } from 'react';

import type { ClientViewState } from '../state/protocol.js';
import type { ClientViewStateStore } from '../state/view-state.js';

export function useClientViewState<T>(
  store: ClientViewStateStore,
  selector: (state: ClientViewState) => T,
): T {
  return useSyncExternalStore(
    store.subscribe,
    useCallback(() => selector(store.getSnapshot()), [selector, store]),
  );
}
