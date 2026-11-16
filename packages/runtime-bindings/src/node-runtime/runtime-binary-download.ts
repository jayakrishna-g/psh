import { httpFetch } from '../core/http.js';
import { RUNTIME_ARTIFACT_HEADERS } from './runtime-artifact-headers.js';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type DownloadRuntimeBinaryOptions = {
  /** Public, anonymously-readable URL of the platform's runtime binary. */
  url: string;
  /** Expected sha256 (hex) from the manifest entry; verified before install. */
  sha256: string;
  /** Optional expected byte size from the manifest entry. */
  size?: number;
  /** Absolute path to write the verified binary to (parent dirs created). */
  destPath: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
};

/**
 * Download a runtime binary from its public (no-auth) manifest URL, verify its
 * sha256 (and size when known), and atomically install it at `destPath` with an
 * executable mode. The binaries live on the public artifact host (the same one
 * python/uv/wheels are fetched from at first run), so no credentials are used.
 *
 * Throws on HTTP failure or any integrity mismatch, leaving no partial file.
 */
export async function downloadRuntimeBinary(options: DownloadRuntimeBinaryOptions): Promise<void> {
  const fetchImpl = options.fetchImpl ?? httpFetch;
  const response = await fetchImpl(options.url, {
    headers: RUNTIME_ARTIFACT_HEADERS, redirect: 'follow', signal: options.signal,
  });
  if (!response.ok) {
    throw new Error(
      `Runtime binary download failed: HTTP ${response.status} ${response.statusText} (${options.url})`,
    );
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== options.sha256) {
    throw new Error(
      `Runtime binary sha256 mismatch: expected ${options.sha256}, got ${actual} (${options.url})`,
    );
  }
  if (typeof options.size === 'number' && bytes.length !== options.size) {
    throw new Error(
      `Runtime binary size mismatch: expected ${options.size}, got ${bytes.length} (${options.url})`,
    );
  }

  mkdirSync(dirname(options.destPath), { recursive: true });
  const partial = `${options.destPath}.partial`;
  try {
    writeFileSync(partial, bytes);
    if (process.platform !== 'win32') chmodSync(partial, 0o755);
    renameSync(partial, options.destPath);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
}
