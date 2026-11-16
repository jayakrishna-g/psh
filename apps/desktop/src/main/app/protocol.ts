/**
 * `zod-file://` — a privileged custom protocol that streams any workspace
 * file's bytes to the renderer (images, pdf, video, audio; pptx in Phase 2),
 * for local AND SSH workspaces. The handler delegates to `FilesystemService`,
 * reusing the provider's existing sandbox guards, so no path can escape the
 * workspace root. `webSecurity` stays on; `bypassCSP` is false.
 *
 * `registerZodFileScheme()` must run BEFORE `app` is ready;
 * `installZodFileProtocol()` after.
 */

import { protocol } from 'electron';
import log from 'electron-log/main.js';
import { Readable } from 'node:stream';

import { parseHttpRange, parseZodFileUrl } from '../../shared/zod-file-url.js';
import {
  FsIsDirectoryError,
  FsNotFoundError,
  FsOutsideRootError,
  FsRangeNotSatisfiableError,
} from '../services/filesystem/errors.js';
import type { FilesystemService } from '../services/filesystem.js';

export const ZOD_FILE_SCHEME = 'zod-file';

export function registerZodFileScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: ZOD_FILE_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true,
      },
    },
  ]);
}

export function installZodFileProtocol(
  filesystemService: FilesystemService,
): void {
  protocol.handle(
    ZOD_FILE_SCHEME,
    (request) => handleZodFileRequest(request, filesystemService),
  );
}

async function handleZodFileRequest(
  request: Request,
  fs: FilesystemService,
): Promise<Response> {
  let parsed;
  try {
    parsed = parseZodFileUrl(request.url);
  } catch {
    return new Response('Bad request', { status: 400 });
  }

  // The file viewer only ever builds workspace-scoped URLs. The picker scopes
  // (local-picker / ssh-picker) map to ROOTLESS providers with no sandbox
  // guard, so streaming them would let any renderer content read arbitrary
  // absolute paths (e.g. zod-file://w/?lp=1&p=/etc/passwd). Refuse them.
  if (parsed.scope.kind !== 'workspace') {
    return new Response('Forbidden', { status: 403 });
  }

  const range = parseHttpRange(request.headers.get('range'));

  let result;
  try {
    result = await fs.openReadStream({ scope: parsed.scope, path: parsed.path }, range);
  } catch (error) {
    if (error instanceof FsOutsideRootError) return new Response('Forbidden', { status: 403 });
    if (error instanceof FsNotFoundError) return new Response('Not found', { status: 404 });
    if (error instanceof FsIsDirectoryError) return new Response('Not a file', { status: 404 });
    if (error instanceof FsRangeNotSatisfiableError) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${error.size}` },
      });
    }
    log.warn('[zod-file] read failed:', error instanceof Error ? error.message : String(error));
    return new Response('Internal error', { status: 500 });
  }

  // Tear down the byte stream (and any SSH `cat` child) when the renderer
  // cancels the request — otherwise media seeking leaks subprocesses.
  if (request.signal.aborted) {
    result.stream.destroy();
  } else {
    request.signal.addEventListener('abort', () => result.stream.destroy(), { once: true });
  }

  const body = Readable.toWeb(result.stream) as ReadableStream<Uint8Array>;
  const headers = new Headers({
    'Content-Type': result.mime,
    'Accept-Ranges': result.acceptRanges ? 'bytes' : 'none',
    'Cache-Control': 'no-store',
  });

  if (result.rangeApplied) {
    headers.set('Content-Range', `bytes ${result.start}-${result.end}/${result.size}`);
    headers.set('Content-Length', String(result.end - result.start + 1));
    return new Response(body, { status: 206, headers });
  }
  // Only declare Content-Length when the size is authoritative (local stat of
  // the exact file streamed). For SSH the size comes from a separate stat than
  // the `cat` body, so a skew would hang/error Chromium — omit it and let the
  // stream's end define the length.
  if (result.acceptRanges) headers.set('Content-Length', String(result.size));
  return new Response(body, { status: 200, headers });
}
