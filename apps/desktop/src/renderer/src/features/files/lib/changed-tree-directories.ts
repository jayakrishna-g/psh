import type { GitStatusEntry } from '@pierre/trees';

/** Ignored paths are presentation metadata, not repository changes. */
export function changedTreeDirectories(
  entries: readonly GitStatusEntry[],
): Set<string> {
  const directories = new Set<string>();
  for (const { path, status } of entries) {
    if (status === 'ignored') continue;
    const parts = path.replace(/\\/g, '/').split('/');
    for (let end = 1; end < parts.length; end++) {
      directories.add(`${parts.slice(0, end).join('/')}/`);
    }
  }
  return directories;
}
