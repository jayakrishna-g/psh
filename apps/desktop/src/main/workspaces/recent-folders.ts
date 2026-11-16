import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import type Store from 'electron-store';
import type { DesktopStoreSchema } from '../config/store.js';

export function rememberRecentFolder(
  store: Store<DesktopStoreSchema>,
  folder: string,
): void {
  const recent = store.get('recentFolders') ?? [];
  store.set('recentFolders', [folder, ...recent.filter((item) => item !== folder)].slice(0, 10));
  store.set('currentFolder', folder);
}

/**
 * Where a folder picker opens: the directory holding the most recently chosen
 * folder that still exists. Since Electron 43 a dialog without `defaultPath`
 * opens in Downloads and the OS no longer restores the last-used directory.
 */
export async function folderPickerDefaultPath(
  store: Pick<Store<DesktopStoreSchema>, 'get'>,
): Promise<string | undefined> {
  for (const folder of store.get('recentFolders') ?? []) {
    const parent = dirname(folder);
    // A drive or filesystem root is its own dirname; nothing above it to open.
    if (parent === folder) continue;
    const found = await stat(parent).catch(() => null);
    if (found?.isDirectory()) return parent;
  }
  return undefined;
}
