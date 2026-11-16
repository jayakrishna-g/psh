import type { WorkspaceFileListResult } from '@/lib/rpc';

/** Retire cached subtrees when a refreshed ancestor no longer contains them. */
export function workspaceDirectoryExists(
  path: string, listings: readonly (WorkspaceFileListResult | undefined)[],
): boolean {
  if (!path) return true;
  const byPath = new Map(listings.filter((listing) => listing !== undefined).map((listing) => [listing.path, listing]));
  const segments = path.split('/');
  for (let i = 0; i < segments.length; i++) {
    const parent = byPath.get(segments.slice(0, i).join('/'));
    if (!parent) continue; // Unloaded ancestors cannot establish deletion.
    const entry = parent.entries.find((item) => item.path === segments.slice(0, i + 1).join('/'));
    if (entry ? entry.kind !== 'directory' : !parent.truncated) return false;
  }
  return true;
}
