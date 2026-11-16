import type { ManagedToolName } from './inventory.js';
import { ToolchainInventory, MANAGED_TOOL_NAMES } from './inventory.js';
import {
  defaultToolchainResolversForTarget,
  rebuildToolchainLib,
} from './links.js';
import { withToolchainInstallLock } from './install-lock.js';
import {
  ArtifactDownloader,
  assertSupportedToolchainPlatform,
  type ToolchainDownloadProgressEvent,
  type ArtifactDownloaderTimeouts,
} from './artifact-downloader.js';
import { runtimeToolchainPaths } from './paths.js';
import { classifyToolchainError, type ToolchainError } from './errors.js';
import {
  buildManagedToolProvidersFromLock,
  loadManagedToolLockFile,
  type ManagedToolLockFile,
} from './providers.js';
import { currentToolchainTargetString } from './targets.js';

export type ToolchainProviderInstallContext = {
  downloader: ArtifactDownloader;
  signal: AbortSignal;
  target: string;
  onProgress: (progress: ToolchainDownloadProgressEvent) => void;
};

export type ToolchainProvider = {
  readonly name: ManagedToolName;
  readonly version: string;
  install(ctx: ToolchainProviderInstallContext): Promise<'installed' | 'unchanged'>;
};

export type PerToolProgress = {
  name: ManagedToolName;
  version: string;
  status: 'pending' | 'checking' | 'downloading' | 'extracting' | 'publishing' | 'done' | 'unchanged' | 'failed';
  bytes: number;
  total: number;
  bytesPerSecond: number;
  elapsedMs: number;
  url: string | null;
  error?: { message: string; class: string };
};

export type ToolchainInstallProgress = {
  tools: PerToolProgress[];
  overall: { bytes: number; total: number; fraction: number };
};

export type ToolchainProgressListener = (progress: ToolchainInstallProgress) => void;

export type ToolchainInstallOrchestratorOptions = {
  baseUrl: string;
  providers: ToolchainProvider[];
  signal: AbortSignal;
  runtimeHome?: string;
  target?: string;
  maxConcurrentDownloads?: number;
  onProgress?: ToolchainProgressListener;
  fetch?: typeof fetch;
  timeouts?: ArtifactDownloaderTimeouts;
};

export type ToolchainInstallResult = {
  installed: ManagedToolName[];
  unchanged: ManagedToolName[];
};

const DEFAULT_MAX_CONCURRENT_DOWNLOADS = 2;

export class ToolchainInstallOrchestrator {
  private readonly downloader: ArtifactDownloader;
  private readonly providers: ToolchainProvider[];
  private readonly signal: AbortSignal;
  private readonly maxConcurrentDownloads: number;
  private readonly onProgress?: ToolchainProgressListener;
  private readonly state: PerToolProgress[];
  private readonly runtimeHome: string;
  private readonly target: string;

  constructor(opts: ToolchainInstallOrchestratorOptions) {
    this.runtimeHome = opts.runtimeHome ?? runtimeToolchainPaths().runtimeHome;
    this.target = opts.target ?? currentToolchainTargetString();
    assertSupportedToolchainPlatform(this.target);
    this.downloader = new ArtifactDownloader({
      baseUrl: opts.baseUrl,
      runtimeHome: this.runtimeHome,
      target: this.target,
      fetch: opts.fetch,
      timeouts: opts.timeouts,
    });
    this.providers = opts.providers;
    this.signal = opts.signal;
    this.maxConcurrentDownloads = normalizeMaxConcurrentDownloads(opts.maxConcurrentDownloads);
    this.onProgress = opts.onProgress;
    this.state = opts.providers.map((provider) => ({
      name: provider.name,
      version: provider.version,
      status: 'pending',
      bytes: 0,
      total: 0,
      bytesPerSecond: 0,
      elapsedMs: 0,
      url: null,
    }));
  }

  async run(): Promise<ToolchainInstallResult> {
    return withToolchainInstallLock(async () => {
      const installed: ManagedToolName[] = [];
      const unchanged: ManagedToolName[] = [];
      const failures: Array<{ provider: ToolchainProvider; err: unknown } | undefined> = [];

      await runWithConcurrency(this.providers, this.maxConcurrentDownloads, async (provider, index) => {
        try {
          const result = await this.runOne(provider, index);
          if (result === 'installed') installed.push(provider.name);
          else unchanged.push(provider.name);
        } catch (err) {
          failures[index] = { provider, err };
        }
      });

      const failureList = failures.filter((failure): failure is { provider: ToolchainProvider; err: unknown } => failure !== undefined);
      try {
        const inventory = ToolchainInventory.atRuntimeHome(this.runtimeHome);
        await rebuildToolchainLib(inventory, defaultToolchainResolversForTarget(this.target), {
          runtimeHome: this.runtimeHome,
          target: this.target,
        });
      } catch (err) {
        // A failed aggregator rebuild should not hide the original provider
        // failure. Callers can inspect inventory and retry.
        if (failureList.length === 0) {
          throw classifyToolchainError(err);
        }
      }

      if (failureList.length > 0) {
        throw classifyToolchainError(failureList[0].err);
      }

      return { installed, unchanged };
    }, { runtimeHome: this.runtimeHome });
  }

  snapshot(): ToolchainInstallProgress {
    const tools = this.state.map((s) => ({ ...s }));
    return { tools, overall: computeOverall(tools) };
  }

  private async runOne(provider: ToolchainProvider, index: number): Promise<'installed' | 'unchanged'> {
    this.state[index].status = 'checking';
    this.emit();
    try {
      const result = await provider.install({
        downloader: this.downloader,
        signal: this.signal,
        target: this.target,
        onProgress: (progress) => {
          this.state[index].status = progress.phase;
          this.state[index].bytes = progress.bytes;
          this.state[index].total = progress.total;
          this.state[index].bytesPerSecond = progress.bytesPerSecond;
          this.state[index].elapsedMs = progress.elapsedMs;
          this.state[index].url = progress.url;
          this.emit();
        },
      });
      this.state[index].status = result === 'installed' ? 'done' : 'unchanged';
      if (result === 'unchanged' && this.state[index].total === 0) {
        this.state[index].total = 1;
        this.state[index].bytes = 1;
      }
      this.emit();
      return result;
    } catch (err) {
      const typed: ToolchainError = classifyToolchainError(err);
      this.state[index].status = 'failed';
      this.state[index].error = {
        message: typed.message,
        class: typed.info.class ?? 'unknown',
      };
      this.emit();
      throw typed;
    }
  }

  private emit(): void {
    this.onProgress?.(this.snapshot());
  }
}

export type InstallManagedToolchainOptions = {
  baseUrl: string;
  lock?: ManagedToolLockFile;
  lockPath?: string;
  tools?: ManagedToolName[];
  runtimeHome?: string;
  target?: string;
  signal?: AbortSignal;
  maxConcurrentDownloads?: number;
  onProgress?: ToolchainProgressListener;
  fetch?: typeof fetch;
  timeouts?: ArtifactDownloaderTimeouts;
};

export async function installManagedToolchain(options: InstallManagedToolchainOptions): Promise<ToolchainInstallResult> {
  const tools = options.tools ?? [...MANAGED_TOOL_NAMES];
  const lock = options.lock ?? (options.lockPath ? await loadManagedToolLockFile(options.lockPath) : null);
  if (!lock) {
    throw new Error('installManagedToolchain requires either `lock` or `lockPath`.');
  }
  const missingPins = tools.filter((name) => !lock[name]);
  if (missingPins.length > 0) {
    throw new Error(`Missing managed tool pin(s): ${missingPins.join(', ')}`);
  }
  const abort = new AbortController();
  if (options.signal) {
    if (options.signal.aborted) abort.abort(options.signal.reason);
    else options.signal.addEventListener('abort', () => abort.abort(options.signal?.reason), { once: true });
  }
  const orchestrator = new ToolchainInstallOrchestrator({
    baseUrl: options.baseUrl,
    providers: buildManagedToolProvidersFromLock(lock, tools),
    signal: abort.signal,
    runtimeHome: options.runtimeHome,
    target: options.target,
    maxConcurrentDownloads: options.maxConcurrentDownloads,
    onProgress: options.onProgress,
    fetch: options.fetch,
    timeouts: options.timeouts,
  });
  return orchestrator.run();
}

function normalizeMaxConcurrentDownloads(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_CONCURRENT_DOWNLOADS;
  if (!Number.isFinite(value)) return DEFAULT_MAX_CONCURRENT_DOWNLOADS;
  return Math.max(1, Math.floor(value));
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  task: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      await task(items[index]!, index);
    }
  });
  await Promise.all(workers);
}

function computeOverall(tools: PerToolProgress[]): ToolchainInstallProgress['overall'] {
  let bytes = 0;
  let total = 0;
  for (const tool of tools) {
    bytes += tool.bytes;
    total += tool.total;
  }
  return {
    bytes,
    total,
    fraction: total > 0 ? Math.min(1, bytes / total) : 0,
  };
}
