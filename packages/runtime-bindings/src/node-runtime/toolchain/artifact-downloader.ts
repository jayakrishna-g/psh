import { httpFetch } from '../../core/http.js';
import { RUNTIME_ARTIFACT_HEADERS } from '../runtime-artifact-headers.js';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  extractToolchainArchive,
  inferToolchainArchiveType,
  type ToolchainArchiveType,
} from './archive-extractor.js';
import {
  ChecksumMismatchError,
  classifyToolchainError,
  ManifestInvalidError,
  ManifestMissingPlatformError,
  NetworkPartialError,
  ArtifactRepoUnauthorizedError,
  ArtifactRepoUnreachableError,
  ToolchainError,
  UnknownToolchainError,
  UnsupportedPlatformError,
} from './errors.js';
import { ToolchainInventory, nowIso, type ManagedToolName } from './inventory.js';
import { defaultToolchainResolversForTarget } from './links.js';
import { resolveCommandCandidate } from './command-candidate.js';
import { currentToolchainTarget, currentToolchainTargetString, isToolchainTarget, splitToolchainTarget } from './targets.js';

export type ToolchainDownloadProgressEvent = {
  phase: 'checking' | 'downloading' | 'extracting' | 'publishing';
  bytes: number;
  total: number;
  bytesPerSecond: number;
  elapsedMs: number;
  url: string;
};

type ManifestFileEntry = {
  platform: string;
  arch: string;
  url: string;
  sha256: string;
  size: number;
  archiveType?: ToolchainArchiveType;
};

type Manifest = {
  name: string;
  version: string;
  files: ManifestFileEntry[];
  uploadedAt?: string;
};

export type ToolchainDownloaderEnsureRequest = {
  name: ManagedToolName;
  version: string;
  onProgress?: (progress: ToolchainDownloadProgressEvent) => void;
  signal?: AbortSignal;
  extract?: (archivePath: string, installDir: string) => Promise<void>;
  archiveType?: ToolchainArchiveType;
  stripComponents?: number;
  force?: boolean;
};

export type ToolchainDownloaderEnsureResult =
  | { status: 'unchanged'; version: string }
  | { status: 'installed'; version: string; sha256: string };

export type ArtifactDownloaderTimeouts = {
  manifestMs?: number;
  downloadMs?: number;
  idleMs?: number;
};

export class ArtifactDownloader {
  private readonly baseUrl: string;
  private readonly runtimeHome: string;
  private readonly inventory: ToolchainInventory;
  private readonly target: string;
  private readonly timeouts: Required<ArtifactDownloaderTimeouts>;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: {
    baseUrl: string;
    runtimeHome: string;
    inventory?: ToolchainInventory;
    target?: string;
    timeouts?: ArtifactDownloaderTimeouts;
    fetch?: typeof fetch;
  }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.runtimeHome = opts.runtimeHome;
    this.inventory = opts.inventory ?? ToolchainInventory.atRuntimeHome(opts.runtimeHome);
    this.target = opts.target ?? currentToolchainTargetString();
    this.timeouts = {
      manifestMs: opts.timeouts?.manifestMs ?? 30_000,
      downloadMs: opts.timeouts?.downloadMs ?? 60_000,
      idleMs: opts.timeouts?.idleMs ?? 60_000,
    };
    this.fetchImpl = opts.fetch ?? httpFetch;
  }

  async ensure(req: ToolchainDownloaderEnsureRequest): Promise<ToolchainDownloaderEnsureResult> {
    const { name, version, signal, extract, force } = req;
    assertSignalNotAborted(signal);

    const manifestUrl = this.manifestUrl(name, version);
    req.onProgress?.({
      phase: 'checking',
      bytes: 0,
      total: 0,
      bytesPerSecond: 0,
      elapsedMs: 0,
      url: manifestUrl,
    });
    const manifest = await this.fetchManifest(name, version, signal);
    const targetParts = splitToolchainTarget(this.target);
    const file = pickFile(manifest, targetParts.platform, targetParts.arch);
    const archiveType = req.archiveType ?? file.archiveType ?? inferToolchainArchiveType(file.url);
    const fileUrl = this.absoluteUrl(file.url);
    const installDir = join(this.runtimeHome, 'toolchain', 'versions', name, version);

    if (!force) {
      const matches = await this.inventory.matchesPinned(name, { version, sha256: file.sha256 });
      if (matches && await installDirHasExpectedCommands(name, installDir, this.target)) {
        return { status: 'unchanged', version };
      }
    }

    const cacheDir = join(this.runtimeHome, 'cache', 'downloads');
    await mkdir(cacheDir, { recursive: true });
    const attemptId = randomUUID();
    const finalPath = join(cacheDir, `${name}-${version}-${this.target}.archive`);
    const partPath = `${finalPath}.${attemptId}.part`;
    const stagingDir = `${installDir}.${attemptId}.staging`;

    try {
      const actualSha = await retryTransient(
        async () => {
          await rm(partPath, { force: true }).catch(() => undefined);
          return this.streamToFile({
            url: fileUrl,
            destPath: partPath,
            expectedSize: file.size,
            onProgress: req.onProgress,
            signal,
          });
        },
        {
          signal,
          cleanup: () => rm(partPath, { force: true }).catch(() => undefined),
        },
      );

      if (actualSha !== file.sha256) {
        throw new ChecksumMismatchError(file.url, file.sha256, actualSha);
      }
      await publishValidatedArchive(partPath, finalPath, file.sha256);

      await rm(stagingDir, { recursive: true, force: true });
      await mkdir(stagingDir, { recursive: true });
      req.onProgress?.({
        phase: 'extracting',
        bytes: file.size,
        total: file.size,
        bytesPerSecond: 0,
        elapsedMs: 0,
        url: fileUrl,
      });
      if (extract) {
        await extract(finalPath, stagingDir);
      } else {
        await extractToolchainArchive({
          archivePath: finalPath,
          destDir: stagingDir,
          archiveType,
          stripComponents: req.stripComponents,
          signal,
        });
      }
      if (!await installDirHasExpectedCommands(name, stagingDir, this.target)) {
        throw new ToolchainError(
          'IncompleteToolArchiveError',
          `Downloaded ${name} archive is missing required commands.`,
          { info: { class: 'corrupt_archive', name, version, path: stagingDir } },
        );
      }
      req.onProgress?.({
        phase: 'publishing',
        bytes: file.size,
        total: file.size,
        bytesPerSecond: 0,
        elapsedMs: 0,
        url: fileUrl,
      });
      assertSignalNotAborted(signal);
      await publishInstallDir(stagingDir, installDir);
    } catch (err) {
      await rm(partPath, { force: true }).catch(() => undefined);
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      throw classifyToolchainError(err, { path: installDir });
    }

    await this.inventory.setEntry(name, {
      version,
      sha256: file.sha256,
      installedAt: nowIso(),
    });

    return { status: 'installed', version, sha256: file.sha256 };
  }

  private absoluteUrl(relPath: string): string {
    return `${this.baseUrl}/${relPath.replace(/^\/+/, '')}`;
  }

  private manifestUrl(name: ManagedToolName, version: string): string {
    return `${this.baseUrl}/manifests/v3/${name}/${version}.json`;
  }

  private async fetchManifest(name: ManagedToolName, version: string, signal?: AbortSignal): Promise<Manifest> {
    const url = this.manifestUrl(name, version);
    let res: Response;
    try {
      res = await fetchWithTimeoutAndRetry(url, {
        fetchImpl: this.fetchImpl,
        signal,
        timeoutMs: this.timeouts.manifestMs,
        purpose: 'manifest fetch',
      });
    } catch (err) {
      throw classifyToolchainError(err, { url });
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => undefined);
      throw new ArtifactRepoUnauthorizedError(url, res.status);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new ArtifactRepoUnreachableError(url, new Error(`manifest GET returned ${res.status}`));
    }
    let json: unknown;
    const bodyTimeout = createTimeoutSignal(signal, this.timeouts.manifestMs);
    try {
      const body = res.body ? Readable.fromWeb(
        res.body as unknown as import('node:stream/web').ReadableStream,
        { signal: bodyTimeout.signal },
      ) : Readable.from([]);
      const chunks: Buffer[] = [];
      for await (const chunk of body) chunks.push(Buffer.from(chunk));
      json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (err) {
      if (bodyTimeout.timedOut) {
        throw new ArtifactRepoUnreachableError(url, new Error(`Manifest body timed out after ${this.timeouts.manifestMs}ms`));
      }
      if (signal?.aborted) throw classifyToolchainError(err, { url });
      throw new ManifestInvalidError(url, 'response was not valid JSON', err as Error);
    } finally {
      bodyTimeout.dispose();
    }
    const manifest = validateManifest(url, json);
    if (manifest.name !== name || manifest.version !== version) {
      throw new ManifestInvalidError(url, `expected ${name}@${version}, received ${manifest.name}@${manifest.version}`);
    }
    return manifest;
  }

  private async streamToFile(opts: {
    url: string;
    destPath: string;
    expectedSize: number;
    signal?: AbortSignal;
    onProgress?: (progress: ToolchainDownloadProgressEvent) => void;
  }): Promise<string> {
    const { url, destPath, expectedSize, signal, onProgress } = opts;

    let res: Response;
    try {
      res = await fetchWithTimeoutAndRetry(url, {
        fetchImpl: this.fetchImpl,
        signal,
        timeoutMs: this.timeouts.downloadMs,
        purpose: 'artifact download',
      });
    } catch (err) {
      throw classifyToolchainError(err, { url });
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => undefined);
      throw new ArtifactRepoUnauthorizedError(url, res.status);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new ArtifactRepoUnreachableError(url, new Error(`GET ${url} returned ${res.status}`));
    }
    if (!res.body) {
      throw new UnknownToolchainError(`Empty response body for ${url}`);
    }

    const hash = createHash('sha256');
    let bytes = 0;
    const startedAt = Date.now();
    let lastEmitAt = 0;

    onProgress?.({ phase: 'downloading', bytes: 0, total: expectedSize, bytesPerSecond: 0, elapsedMs: 0, url });

    const reader = (res.body as unknown as ReadableStream<Uint8Array>).getReader();
    const idleTimeoutMs = this.timeouts.idleMs;
    const idle = createIdleAbort(signal, idleTimeoutMs, () => {
      void reader.cancel(new Error('Download stalled')).catch(() => undefined);
    });
    const node = new Readable({
      async read() {
        try {
          idle.reset();
          const { done, value } = await reader.read();
          if (done) {
            this.push(null);
            return;
          }
          if (value) {
            hash.update(value);
            bytes += value.byteLength;
            if (onProgress) {
              const now = Date.now();
              if (now - lastEmitAt >= 100 || bytes >= expectedSize) {
                lastEmitAt = now;
                const elapsedMs = Math.max(1, now - startedAt);
                onProgress({
                  phase: 'downloading',
                  bytes,
                  total: expectedSize,
                  bytesPerSecond: Math.round((bytes / elapsedMs) * 1000),
                  elapsedMs,
                  url,
                });
              }
            }
            this.push(Buffer.from(value));
          }
        } catch (err) {
          this.destroy(err as Error);
        }
      },
    });

    await mkdir(dirname(destPath), { recursive: true });
    const file = createWriteStream(destPath);
    try {
      await pipeline(node, file, { signal: idle.signal });
    } catch (err) {
      if (idle.timedOut) {
        throw new ArtifactRepoUnreachableError(url, new Error(`Download stalled for ${idleTimeoutMs}ms`));
      }
      let actualSize = 0;
      try {
        actualSize = (await stat(destPath)).size;
      } catch {
        // ignore
      }
      if (actualSize > 0 && actualSize < expectedSize) {
        throw new NetworkPartialError(url, actualSize, expectedSize, err as Error);
      }
      throw classifyToolchainError(err, { url, path: destPath });
    } finally {
      idle.dispose();
      // Destroying the Node pipeline does not cancel its Web stream reader.
      // Release the HTTP body on cancellation/errors as well as normal EOF.
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }

    if (bytes !== expectedSize) {
      throw new NetworkPartialError(url, bytes, expectedSize);
    }
    return hash.digest('hex');
  }
}

function pickFile(manifest: Manifest, platform: string, arch: string): ManifestFileEntry {
  const file = manifest.files.find((f) => f.platform === platform && f.arch === arch);
  if (!file) {
    throw new ManifestMissingPlatformError(manifest.name, manifest.version, platform, arch);
  }
  return file;
}

async function installDirHasExpectedCommands(name: ManagedToolName, installDir: string, target: string): Promise<boolean> {
  const resolvers = defaultToolchainResolversForTarget(target)[name] ?? [];
  if (resolvers.length === 0) return existsSync(installDir);
  for (const resolver of resolvers) {
    if (!await resolveCommandCandidate(installDir, resolver.candidates)) return false;
  }
  return true;
}

const RETRY_DELAYS_MS = [0, 250, 750] as const;

async function fetchWithTimeoutAndRetry(
  url: string,
  opts: {
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
    timeoutMs: number;
    purpose: string;
  },
): Promise<Response> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt += 1) {
    assertSignalNotAborted(opts.signal);
    const timeout = createTimeoutSignal(opts.signal, opts.timeoutMs);
    try {
      const res = await opts.fetchImpl(url, { signal: timeout.signal, headers: RUNTIME_ARTIFACT_HEADERS });
      if (isRetryableStatus(res.status) && attempt < RETRY_DELAYS_MS.length - 1) {
        await res.body?.cancel().catch(() => undefined);
        await delay(RETRY_DELAYS_MS[attempt + 1], opts.signal);
        continue;
      }
      return res;
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      const typed = timeout.timedOut
        ? new ArtifactRepoUnreachableError(url, new Error(`${opts.purpose} timed out after ${opts.timeoutMs}ms`))
        : classifyToolchainError(err, { url });
      lastError = typed;
      if (
        attempt < RETRY_DELAYS_MS.length - 1 &&
        (timeout.timedOut || isRetryableFetchError(err) || isTransientNetworkError(typed))
      ) {
        await delay(RETRY_DELAYS_MS[attempt + 1], opts.signal);
        continue;
      }
      throw typed;
    } finally {
      timeout.dispose();
    }
  }
  throw classifyToolchainError(lastError, { url });
}

async function retryTransient<T>(
  fn: () => Promise<T>,
  opts: { signal?: AbortSignal; cleanup?: () => Promise<unknown> },
): Promise<T> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt += 1) {
    assertSignalNotAborted(opts.signal);
    try {
      return await fn();
    } catch (err) {
      const typed = classifyToolchainError(err);
      lastError = typed;
      await opts.cleanup?.().catch(() => undefined);
      if (attempt < RETRY_DELAYS_MS.length - 1 && isTransientNetworkError(typed)) {
        await delay(RETRY_DELAYS_MS[attempt + 1], opts.signal);
        continue;
      }
      throw typed;
    }
  }
  throw classifyToolchainError(lastError);
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function isTransientNetworkError(err: unknown): boolean {
  return err instanceof ArtifactRepoUnreachableError || err instanceof NetworkPartialError;
}

function isRetryableFetchError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError') return false;
  const code = (err as NodeJS.ErrnoException).code
    ?? ((err as Error & { cause?: NodeJS.ErrnoException }).cause?.code);
  return (
    err instanceof TypeError ||
    code === 'ENOTFOUND' ||
    code === 'ECONNREFUSED' ||
    code === 'EAI_AGAIN' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT'
  );
}

function createTimeoutSignal(parent: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  timedOut: boolean;
  dispose: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason);
    else parent.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  return {
    signal: controller.signal,
    get timedOut() {
      return timedOut;
    },
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onAbort);
    },
  };
}

function createIdleAbort(
  parent: AbortSignal | undefined,
  timeoutMs: number,
  onTimeout?: () => void,
): {
  signal: AbortSignal;
  timedOut: boolean;
  reset: () => void;
  dispose: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason);
    else parent.addEventListener('abort', onAbort, { once: true });
  }
  const reset = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      onTimeout?.();
      controller.abort(new Error(`No bytes received for ${timeoutMs}ms`));
    }, timeoutMs);
  };
  return {
    signal: controller.signal,
    get timedOut() {
      return timedOut;
    },
    reset,
    dispose: () => {
      if (timer) clearTimeout(timer);
      parent?.removeEventListener('abort', onAbort);
    },
  };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UnknownToolchainError('Operation cancelled before retry', undefined, { aborted: true }));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new UnknownToolchainError('Operation cancelled before retry', undefined, { aborted: true }));
    }, { once: true });
  });
}

function validateManifest(url: string, raw: unknown): Manifest {
  if (typeof raw !== 'object' || raw === null) {
    throw new ManifestInvalidError(url, 'expected an object');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.name !== 'string') throw new ManifestInvalidError(url, 'missing string `name`');
  if (typeof obj.version !== 'string') throw new ManifestInvalidError(url, 'missing string `version`');
  if (!Array.isArray(obj.files)) throw new ManifestInvalidError(url, 'missing array `files`');
  const files: ManifestFileEntry[] = obj.files.map((f, i) => {
    if (typeof f !== 'object' || f === null) throw new ManifestInvalidError(url, `files[${i}] is not an object`);
    const e = f as Record<string, unknown>;
    if (typeof e.platform !== 'string') throw new ManifestInvalidError(url, `files[${i}].platform missing`);
    if (typeof e.arch !== 'string') throw new ManifestInvalidError(url, `files[${i}].arch missing`);
    if (typeof e.url !== 'string') throw new ManifestInvalidError(url, `files[${i}].url missing`);
    if (typeof e.sha256 !== 'string') throw new ManifestInvalidError(url, `files[${i}].sha256 missing`);
    if (typeof e.size !== 'number') throw new ManifestInvalidError(url, `files[${i}].size missing`);
    if (
      e.archiveType !== undefined &&
      e.archiveType !== 'tar.gz' &&
      e.archiveType !== 'tar.xz' &&
      e.archiveType !== 'zip'
    ) {
      throw new ManifestInvalidError(url, `files[${i}].archiveType invalid`);
    }
    return {
      platform: e.platform,
      arch: e.arch,
      url: e.url,
      sha256: e.sha256,
      size: e.size,
      archiveType: e.archiveType as ToolchainArchiveType | undefined,
    };
  });
  return { name: obj.name, version: obj.version, files, uploadedAt: typeof obj.uploadedAt === 'string' ? obj.uploadedAt : undefined };
}

function assertSignalNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new UnknownToolchainError('Operation cancelled before it started', undefined, { aborted: true });
  }
}

async function publishValidatedArchive(partPath: string, finalPath: string, expectedSha256: string): Promise<void> {
  try {
    await rename(partPath, finalPath);
    return;
  } catch (err) {
    if (!isFsErrorCode(err, 'EEXIST')) throw err;
  }

  const existingSha = await sha256File(finalPath).catch(() => null);
  if (existingSha === expectedSha256) {
    await rm(partPath, { force: true });
    return;
  }
  await rm(finalPath, { force: true });
  await rename(partPath, finalPath);
}

async function publishInstallDir(stagingDir: string, installDir: string): Promise<void> {
  await rm(installDir, { recursive: true, force: true });
  await mkdir(dirname(installDir), { recursive: true });
  try {
    await rename(stagingDir, installDir);
  } catch (err) {
    if (!isFsErrorCode(err, 'EEXIST') && !isFsErrorCode(err, 'ENOTEMPTY')) throw err;
    await rm(installDir, { recursive: true, force: true });
    await rename(stagingDir, installDir);
  }
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const input = createReadStream(path);
    input.on('data', (chunk) => hash.update(chunk));
    input.on('error', reject);
    input.on('end', () => resolve(hash.digest('hex')));
  });
}

function isFsErrorCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === code;
}

export function assertSupportedToolchainPlatform(target: string | null = currentToolchainTarget()): void {
  if (!target || !isToolchainTarget(target)) {
    const dashAt = target?.indexOf('-') ?? -1;
    const platform = target && dashAt > 0 ? target.slice(0, dashAt) : process.platform;
    const arch = target && dashAt > 0 ? target.slice(dashAt + 1) : process.arch;
    throw new UnsupportedPlatformError(platform, arch);
  }
}
