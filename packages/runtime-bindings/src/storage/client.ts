import { runtimeResponse } from '../runtime-api/api.js';
import type {
  StorageNode,
  StorageRemovalJob,
  StorageRemovalResult,
  StorageUsageReport,
  StorageWorktreesReport,
} from './types.js';

/** A full scan of the data folder; slower over SSH and with an antivirus. */
const REPORT_TIMEOUT_MS = 300_000;
/** Worktrees hold dependencies and build output: walking them takes longest. */
const WORKTREES_TIMEOUT_MS = 900_000;
const REQUEST_TIMEOUT_MS = 120_000;
const POLL_MS = 1_000;

/** Settings → Storage on one runtime's computer (`/api/storage`). */
export class RuntimeStorageClient {
  constructor(readonly runtimeUrl: string) {}

  private async request<T>(path: string, init: { method?: 'GET' | 'POST'; json?: unknown; timeout?: number } = {}): Promise<T> {
    const response = await runtimeResponse(this.runtimeUrl, `/api/storage${path}`, {
      method: init.method ?? 'GET',
      ...(init.json === undefined ? {} : { json: init.json }),
      timeout: init.timeout ?? REQUEST_TIMEOUT_MS,
      retry: 0,
    });
    return response.json() as Promise<T>;
  }

  /** The latest report, measured again with `refresh` (a recent one is reused otherwise). */
  report(refresh = false): Promise<StorageUsageReport> {
    return this.request(refresh ? '?refresh=true' : '', { timeout: REPORT_TIMEOUT_MS });
  }

  /** One folder inside Cairnly's folders, for looking deeper than the report keeps. */
  scanPath(path: string): Promise<StorageNode> {
    return this.request('/scan-path', { method: 'POST', json: { path }, timeout: REPORT_TIMEOUT_MS });
  }

  /** The worktrees Cairnly made, with sizes; slower than the report, so asked for apart from it. */
  worktrees(refresh = false): Promise<StorageWorktreesReport> {
    return this.request(`/worktrees${refresh ? '?refresh=true' : ''}`, { timeout: WORKTREES_TIMEOUT_MS });
  }

  /** Checks each path again and starts deleting what may go. */
  startRemoval(paths: string[]): Promise<StorageRemovalJob> {
    return this.request('/removals', { method: 'POST', json: { paths } });
  }

  removal(id: string): Promise<StorageRemovalJob> {
    return this.request(`/removals/${encodeURIComponent(id)}`);
  }

  /**
   * Removes `paths` and waits for the end, however long the deletion takes;
   * `onProgress` hears each poll.
   */
  async remove(paths: string[], onProgress?: (job: StorageRemovalJob) => void): Promise<StorageRemovalResult> {
    let job = await this.startRemoval(paths);
    onProgress?.(job);
    while (!job.finished) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      job = await this.removal(job.id);
      onProgress?.(job);
    }
    return job.result ?? { removed: [], kept: [], freedBytes: 0 };
  }
}
