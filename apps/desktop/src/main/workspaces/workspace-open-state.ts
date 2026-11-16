import type Store from 'electron-store';
import type { DesktopStoreSchema } from '../config/store.js';

/**
 * A pending external launch is a recovery fallback, not a permanent override.
 * Once the user deliberately chooses another workspace, that newer intent wins.
 */
export function supersedePendingWorkspaceOpen(store: Store<DesktopStoreSchema>): void {
  if (store.get('pendingOpenWorkspacePath')) {
    store.set('pendingOpenWorkspacePath', null);
  }
}
