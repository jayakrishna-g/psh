/**
 * Pure link-classification + path-resolution helpers for routing markdown
 * links into the integrated browser / file viewer.
 *
 * Kept free of React / Streamdown imports so it can be unit-tested directly
 * (see `tests/link-routing.test.mts`). The security-sensitive bit is
 * `toWorkspaceRelative`: it must never resolve to a path outside the
 * workspace (traversal or absolute escapes), because the caller hands its
 * result to the file viewer.
 */

export function isWebUrl(href: string | undefined): boolean {
  if (!href) return false;
  try {
    const proto = new URL(href).protocol;
    return proto === 'http:' || proto === 'https:';
  } catch {
    return false;
  }
}

export function isOsHandledScheme(href: string): boolean {
  try {
    const proto = new URL(href).protocol;
    return proto === 'mailto:' || proto === 'tel:';
  } catch {
    return false;
  }
}

export function looksLikePath(href: string): boolean {
  if (/^file:\/\//i.test(href)) return true;
  if (/^(\/|\.\/|\.\.\/|~\/)/.test(href)) return true;
  if (/^[a-zA-Z]:[\\/]/.test(href)) return true; // Windows absolute
  // No scheme + contains a separator → treat as a relative path.
  return !/^[a-z][a-z0-9+.-]*:/i.test(href) && href.includes('/');
}

/**
 * Resolve an href to a workspace-relative, forward-slash path — or null when it
 * isn't a file inside the workspace. Handles `file://` URIs, absolute paths
 * (relativized against `workspaceRoot`), and relative paths. Rejects anything
 * that escapes the workspace (`..`) or resolves outside the root.
 */
export function toWorkspaceRelative(href: string, workspaceRoot: string | null): string | null {
  let raw: string;
  if (/^file:\/\//i.test(href)) {
    try {
      raw = decodeURIComponent(new URL(href).pathname);
    } catch {
      return null;
    }
  } else if (/^[a-zA-Z]:[\\/]/.test(href)) {
    // Windows drive-letter absolute path (`C:\…` / `C:/…`). Must be checked
    // before the scheme test below, since `C:` otherwise reads as a scheme.
    raw = href;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
    return null; // some other scheme — not a file path
  } else {
    // Browsers URL-encode the `href` attribute of `<a>` tags, so a relative
    // link emitted by the model with non-ASCII characters (e.g. Chinese
    // filenames like `部署总结.md`) arrives here as `%E9%83%A8…`.
    // The file lives on disk with the decoded name, so decode here — same as
    // the `file://` branch above. A malformed sequence is not a valid path.
    try {
      raw = decodeURIComponent(href);
    } catch {
      return null;
    }
  }

  let normalized = raw.replace(/\\/g, '/');
  // A `file:///C:/...` URI yields a pathname of `/C:/...`; drop the leading
  // slash so it reads as a Windows-absolute path comparable to the root.
  if (/^\/[a-zA-Z]:\//.test(normalized)) {
    normalized = normalized.slice(1);
  }
  const isAbsolute = normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized);

  let rel: string;
  if (isAbsolute) {
    if (!workspaceRoot) return null;
    const root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normalized === root) return null; // the root itself, not a file
    if (!normalized.startsWith(`${root}/`)) return null; // outside the workspace
    rel = normalized.slice(root.length + 1);
  } else {
    rel = normalized.replace(/^\.\//, '');
  }

  rel = rel.replace(/^\/+/, '');
  if (!rel || rel.startsWith('#') || rel.startsWith('?')) return null;
  // Defensive: never allow traversal out of the workspace.
  if (rel.split('/').includes('..')) return null;
  return rel;
}

export type InlineCodeFileRef = { path: string; line?: number; column?: number };

const POSITION_SUFFIX = /:(\d+)(?::(\d+))?$/;
const FILE_EXTENSION = /\.[A-Za-z0-9_-]+$/;
const VERSION_SUFFIX = /\d\.\d[^.]*$/;
const NUMERIC_DOTTED = /^\d+(?:\.\d+)+$/;
const HOSTNAME_TLDS = new Set([
  'com', 'net', 'org', 'io', 'dev', 'app', 'ai', 'co', 'edu', 'gov', 'info', 'xyz', 'me', 'cloud', 'link',
]);

/**
 * The file an inline code span names, if it reads as one — T3 Code's rule
 * (`inlineCodeFilePathCandidate`): a path needs a separator or a `:line`
 * suffix, so `cli.py:12` and `src/a.ts` count while `cli.py`, `npm test`,
 * `localhost:3000`, `example.com/x` and `v1.2.3` stay plain code. A trailing
 * `:line[:column]` becomes the location to open at.
 */
export function inlineCodeFileRef(codeText: string): InlineCodeFileRef | null {
  const trimmed = codeText.trim();
  if (!trimmed || /[\s`]/.test(trimmed) || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return null;
  const windowsAbsolute = /^[a-zA-Z]:[\\/]/.test(trimmed);
  const candidate = windowsAbsolute ? trimmed : trimmed.replaceAll('\\', '/');
  const position = POSITION_SUFFIX.exec(candidate);
  const path = position ? candidate.slice(0, position.index) : candidate;
  if (!path || (!position && !/[\\/]/.test(path))) return null;
  const explicit = /^(~\/|\.{1,2}\/|\/)/.test(path) || windowsAbsolute;
  if (!explicit) {
    if (path.endsWith('/')) return null;
    const first = path.split('/')[0] ?? path;
    const labels = first.toLowerCase().split('.');
    if (first === 'localhost' || NUMERIC_DOTTED.test(first)) return null;
    if (labels.length > 1 && HOSTNAME_TLDS.has(labels.at(-1)!)) return null;
    const basename = path.split('/').at(-1) ?? '';
    if (VERSION_SUFFIX.test(basename) || !FILE_EXTENSION.test(basename)) return null;
  }
  return {
    path,
    ...(position ? { line: Number(position[1]) } : {}),
    ...(position?.[2] ? { column: Number(position[2]) } : {}),
  };
}

/**
 * The indexed workspace file a reply's path means: the path itself, or else
 * the one file whose path ends with it (`cli.py` for `local_runtime/cli.py`).
 * Ambiguous or unknown names are not guessed.
 */
export function findIndexedFile(relativePath: string, paths: readonly string[]): string | null {
  const lookup = indexedFileLookup(paths);
  if (lookup.exact.has(relativePath)) return relativePath;
  const suffix = `/${relativePath}`;
  let match: string | null = null;
  for (const path of lookup.byName.get(fileName(relativePath)) ?? []) {
    if (!path.endsWith(suffix)) continue;
    if (match) return null;
    match = path;
  }
  return match;
}

type IndexedFileLookup = { exact: ReadonlySet<string>; byName: ReadonlyMap<string, readonly string[]> };

/** Built once per index array, so every inline-code span in a streaming reply
 *  is a couple of map lookups rather than a scan of up to 25k paths. */
const indexedFileLookups = new WeakMap<readonly string[], IndexedFileLookup>();

function indexedFileLookup(paths: readonly string[]): IndexedFileLookup {
  let lookup = indexedFileLookups.get(paths);
  if (lookup) return lookup;
  const byName = new Map<string, string[]>();
  for (const path of paths) {
    const name = fileName(path);
    const same = byName.get(name);
    if (same) same.push(path);
    else byName.set(name, [path]);
  }
  lookup = { exact: new Set(paths), byName };
  indexedFileLookups.set(paths, lookup);
  return lookup;
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}
