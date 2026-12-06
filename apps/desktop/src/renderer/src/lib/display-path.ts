/**
 * Paths as people read them. Pure string helpers that never touch the
 * filesystem: a shortened path is for display only, so keep the original for
 * tooltips, links and opening files.
 */

/** `/Users/me/x` → `~/x` (likewise `/home/me`, `C:\Users\me`); anything else as given. */
export function abbreviateHomePath(path: string): string {
  return path
    .replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, '~');
}

/**
 * A path relative to the workspace it belongs to — `src/app.ts` rather than
 * `/Users/me/DEV/app/src/app.ts`. The workspace root itself reads as its
 * folder name, a path outside the workspace falls back to `~/…`, and a
 * relative path is already as short as it gets.
 */
export function workspaceDisplayPath(path: string, workspaceRoot: string | null | undefined): string {
  const root = workspaceRoot?.replace(/\\/g, '/').replace(/\/+$/, '');
  if (root) {
    const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normalized === root) return root.slice(root.lastIndexOf('/') + 1) || path;
    if (normalized.startsWith(`${root}/`)) return normalized.slice(root.length + 1);
  }
  return abbreviateHomePath(path);
}

/**
 * A path cut in the middle to fit `max` characters: its head, then as much of
 * its tail as fits, since the last folders are what tell paths apart —
 * `~/…/cairnly/ui-improvements` rather than `~/DEV/cairnly.worktrees/cairnly/ui-imp…`.
 */
export function compactPath(path: string, max = 34): string {
  if (path.length <= max) return path;
  const parts = path.split('/');
  const head = parts[0];
  let tail = parts[parts.length - 1];
  for (let index = parts.length - 2; index > 0; index -= 1) {
    const next = `${parts[index]}/${tail}`;
    if (`${head}/…/${next}`.length > max) break;
    tail = next;
  }
  return `${head}/…/${tail}`;
}
