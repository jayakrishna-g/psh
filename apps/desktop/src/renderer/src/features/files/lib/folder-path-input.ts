/**
 * Typed folder paths for the folder picker, POSIX style: remote machines are
 * reached over SSH and name their folders with forward slashes.
 */

type ListedEntry = { name: string; path: string; kind: string };

function tidy(path: string): string {
  const collapsed = path.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

/**
 * The folder a typed path names: as typed when it starts at the top (`/`) or
 * at home (`~`), otherwise inside `base`, the folder on screen. The machine
 * resolves `..` and `~` when it lists the folder.
 */
export function resolveTypedFolder(typed: string, base: string): string | null {
  const value = typed.trim();
  if (!value) return null;
  if (value.startsWith('/') || value.startsWith('~')) return tidy(value);
  return tidy(`${base.replace(/\/+$/, '')}/${value}`);
}

/**
 * Where completions for a typed path come from: the folder named before its
 * last slash, and the start of the name typed after it. Nothing while only
 * `~` is typed; the slash after it lists home.
 */
export function completionSource(typed: string, base: string): { folder: string; partial: string } | null {
  const value = typed.trimStart();
  if (!value || /^~[^/]*$/.test(value)) return null;
  const cut = value.lastIndexOf('/');
  if (cut === -1) return { folder: base, partial: value };
  const folder = resolveTypedFolder(value.slice(0, cut) || '/', base);
  return folder ? { folder, partial: value.slice(cut + 1) } : null;
}

/** The typed path with its last name completed, ready for the next one. */
export function completeTypedPath(typed: string, name: string): string {
  const value = typed.trimStart();
  return `${value.slice(0, value.lastIndexOf('/') + 1)}${name}/`;
}

/** Folders whose names start with what was typed, then those that contain it. */
export function matchingFolders<T extends ListedEntry>(entries: readonly T[], partial: string, limit = 8): T[] {
  const folders = entries.filter((entry) => entry.kind === 'directory');
  const needle = partial.toLowerCase();
  if (!needle) return folders.slice(0, limit);
  const starts = folders.filter((entry) => entry.name.toLowerCase().startsWith(needle));
  const contains = folders.filter((entry) => {
    const name = entry.name.toLowerCase();
    return !name.startsWith(needle) && name.includes(needle);
  });
  return [...starts, ...contains].slice(0, limit);
}

/** The folder holding `path`, or null at the top and at home as typed. */
export function parentFolderPath(path: string): string | null {
  const trimmed = path.replace(/\/+$/, '');
  if (!trimmed || trimmed === '~') return null;
  const cut = trimmed.lastIndexOf('/');
  if (cut === -1) return null;
  return cut === 0 ? '/' : trimmed.slice(0, cut);
}

/** A path as it reads from home: `~/code` for `/home/ada/code`. */
export function homeRelativePath(path: string, home: string | null): string {
  if (!home || home === '/') return path;
  if (path === home) return '~';
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
