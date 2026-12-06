/**
 * `cairnly-file://` URL construction + parsing, shared between the renderer (builds
 * `<img src>`/`<iframe src>` URLs) and the main-process protocol handler (parses
 * them back into a filesystem scope + path).
 *
 * Format: a constant host `w` plus query params, so workspace IDs and relative
 * paths travel as fully-encoded values and never hit host-charset or
 * path-segment hazards:
 *
 *   cairnly-file://w/?ws=<workspaceId>&p=<relPath>     (workspace scope)
 *   cairnly-file://w/?sp=<sessionId>&p=<relPath>       (ssh-picker scope)
 *   cairnly-file://w/?lp=1&p=<absPath>                 (local-picker scope)
 *   cairnly-file://<workspaceId>/<relPath>              (document viewer scope)
 *
 * The document form keeps the workspace in the host and the file in the URL
 * path. Unlike the query-param form, relative references inside an HTML file
 * then resolve naturally (CSS, scripts, images, and nested pages).
 */

import type { FileSystemScope } from './fs-types.js';

const CAIRNLY_FILE_BASE = 'cairnly-file://w/';

// Workspace IDs come from the runtime and are deliberately host-safe. Keeping
// this strict avoids URL-host canonicalisation changing the scope identifier.
const BROWSER_WORKSPACE_ID_RE = /^ws_[0-9a-f]{12}$/;

export type ParsedCairnlyFileUrl = { scope: FileSystemScope; path: string };

export class CairnlyFileUrlError extends Error {}

export function buildCairnlyFileUrl(scope: FileSystemScope, relPath: string): string {
  const url = new URL(CAIRNLY_FILE_BASE);
  if (scope.kind === 'workspace') url.searchParams.set('ws', scope.workspaceId);
  else if (scope.kind === 'ssh-picker') url.searchParams.set('sp', scope.sessionId);
  else url.searchParams.set('lp', '1');
  url.searchParams.set('p', relPath);
  return url.toString();
}

/**
 * Build a workspace file URL suitable for top-level browser navigation.
 * Relative resources referenced by the document remain in the same workspace
 * host and are still served through the filesystem sandbox.
 */
export function buildCairnlyFileDocumentUrl(workspaceId: string, relPath: string): string {
  if (!BROWSER_WORKSPACE_ID_RE.test(workspaceId)) {
    throw new CairnlyFileUrlError('Malformed browser workspace id');
  }
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) throw new CairnlyFileUrlError('Missing path');
  const encodedPath = normalized.split('/').map(encodeURIComponent).join('/');
  return `cairnly-file://${workspaceId}/${encodedPath}`;
}

export function parseCairnlyFileUrl(rawUrl: string): ParsedCairnlyFileUrl {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new CairnlyFileUrlError('Malformed cairnly-file URL');
  }
  if (url.protocol !== 'cairnly-file:') throw new CairnlyFileUrlError('Unexpected scheme');

  // Document-viewer form. The workspace ID lives in the host so relative
  // document resources cannot accidentally drop it during URL resolution.
  if (url.hostname !== 'w') {
    if (!BROWSER_WORKSPACE_ID_RE.test(url.hostname)) {
      throw new CairnlyFileUrlError('Malformed browser workspace id');
    }
    const encodedPath = url.pathname.replace(/^\/+/, '');
    if (!encodedPath) throw new CairnlyFileUrlError('Missing path');
    let path: string;
    try {
      path = encodedPath.split('/').map(decodeURIComponent).join('/');
    } catch {
      throw new CairnlyFileUrlError('Malformed path');
    }
    return { scope: { kind: 'workspace', workspaceId: url.hostname }, path };
  }

  const path = url.searchParams.get('p');
  if (path === null) throw new CairnlyFileUrlError('Missing path');

  // Scratchpad attachments are runtime HTTP resources, never workspace paths.
  if (['sk', 'sid', 'sr'].some((key) => url.searchParams.has(key))) {
    throw new CairnlyFileUrlError('Scratchpad content must be loaded from the runtime');
  }

  const ws = url.searchParams.get('ws');
  const sp = url.searchParams.get('sp');
  const lp = url.searchParams.get('lp');
  let scope: FileSystemScope;
  if (ws) scope = { kind: 'workspace', workspaceId: ws };
  else if (sp) scope = { kind: 'ssh-picker', sessionId: sp };
  else if (lp) scope = { kind: 'local-picker' };
  else throw new CairnlyFileUrlError('Missing scope');

  return { scope, path };
}

/** A single HTTP byte range, resolved against the file size by the provider. */
export type ByteRangeSpec = { start?: number; end?: number; suffix?: number };

/**
 * Parse a single-range `Range: bytes=…` header. Returns undefined for absent,
 * malformed, or multi-range headers (caller serves the full file). Suffix
 * (`bytes=-N`) is returned as `{ suffix: N }` and resolved against size later.
 */
export function parseHttpRange(header: string | null | undefined): ByteRangeSpec | undefined {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return undefined;
  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') return undefined;
  if (startStr === '') return { suffix: Number(endStr) };
  const start = Number(startStr);
  if (endStr === '') return { start };
  const end = Number(endStr);
  if (end < start) return undefined;
  return { start, end };
}
