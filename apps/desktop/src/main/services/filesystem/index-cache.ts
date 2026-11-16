import type {
  WorkspaceFileIndexRequest,
  WorkspaceFileIndexResult,
} from '../../../shared/fs-types.js';

const DEFAULT_INDEX_CACHE_TTL_MS = 15_000;

type CacheEntry = {
  expiresAt: number;
  result: WorkspaceFileIndexResult;
};

export function buildWorkspaceIndexCacheKey(request: WorkspaceFileIndexRequest): string {
  return [
    request.workspaceId,
    request.includeHidden === true ? 'hidden' : 'visible',
    request.limit ?? 'default',
  ].join(':');
}

export class WorkspaceFileIndexCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<WorkspaceFileIndexResult>>();
  private readonly workspaceEpochs = new Map<string, number>();
  private globalEpoch = 0;

  constructor(private readonly ttlMs = DEFAULT_INDEX_CACHE_TTL_MS) {}

  async getOrLoad(
    request: WorkspaceFileIndexRequest,
    loader: () => Promise<WorkspaceFileIndexResult>,
  ): Promise<WorkspaceFileIndexResult> {
    const key = buildWorkspaceIndexCacheKey(request);
    const now = Date.now();
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }

    const globalEpoch = this.globalEpoch;
    const workspaceEpoch = this.workspaceEpochs.get(request.workspaceId) ?? 0;
    const inFlightKey = `${globalEpoch}:${workspaceEpoch}:${key}`;
    const existing = this.inFlight.get(inFlightKey);
    if (existing) return existing;

    const loading = loader()
      .then((result) => {
        if (
          this.globalEpoch === globalEpoch
          && (this.workspaceEpochs.get(request.workspaceId) ?? 0) === workspaceEpoch
        ) {
          this.entries.set(key, {
            result,
            // Slow remote indexes should receive the full TTL after loading.
            expiresAt: Date.now() + this.ttlMs,
          });
        }
        return result;
      })
      .finally(() => {
        if (this.inFlight.get(inFlightKey) === loading) {
          this.inFlight.delete(inFlightKey);
        }
      });
    this.inFlight.set(inFlightKey, loading);
    return loading;
  }

  invalidate(workspaceId?: string): void {
    if (!workspaceId) {
      this.globalEpoch += 1;
      this.entries.clear();
      this.inFlight.clear();
      return;
    }
    this.workspaceEpochs.set(workspaceId, (this.workspaceEpochs.get(workspaceId) ?? 0) + 1);
    for (const key of this.entries.keys()) {
      if (key.startsWith(`${workspaceId}:`)) this.entries.delete(key);
    }
    for (const key of this.inFlight.keys()) {
      if (key.includes(`:${workspaceId}:`)) this.inFlight.delete(key);
    }
  }
}
