import { runtimeJson, runtimeResponse } from '../runtime-api/api.js';
import type {
  WorkspaceContentSearchResult,
  RuntimeFileCreateFolderResult,
  RuntimeFileIndexResult,
  RuntimeFileListResult,
  RuntimeFileResolveResult,
  RuntimeFilesystemCapabilities,
  WorkspaceFilePreviewResult,
  WorkspaceFileWriteResult,
} from './filesystem-types.js';

export * from './filesystem-types.js';

/** A host-bound API; callers resolve the current endpoint on every operation. */
export class RuntimeFilesystemClient {
  constructor(
    readonly runtimeUrl: string,
    readonly workspaceId: string,
  ) {}

  private path(
    operation: string,
    params: Record<string, string | number | boolean | undefined> = {},
  ): string {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) query.set(key, String(value));
    }
    return `/api/workspaces/${encodeURIComponent(this.workspaceId)}/filesystem/${operation}?${query}`;
  }

  capabilities(): Promise<RuntimeFilesystemCapabilities> {
    return runtimeJson(this.runtimeUrl, this.path('capabilities'));
  }

  listChildren(options: {
    path?: string;
    includeHidden?: boolean;
    directoriesOnly?: boolean;
    limit?: number;
  }): Promise<RuntimeFileListResult> {
    return runtimeJson(this.runtimeUrl, this.path('children', options));
  }

  index(options: {
    includeHidden?: boolean;
    limit?: number;
  }): Promise<RuntimeFileIndexResult> {
    return runtimeJson(this.runtimeUrl, this.path('index', options));
  }

  async search(options: { query: string; caseSensitive?: boolean; wholeWord?: boolean }, signal?: AbortSignal): Promise<WorkspaceContentSearchResult> {
    const response = await runtimeResponse(this.runtimeUrl, this.path('search', options), { signal });
    return response.json() as Promise<WorkspaceContentSearchResult>;
  }

  preview(
    path: string,
    maxBytes?: number,
  ): Promise<WorkspaceFilePreviewResult> {
    return runtimeJson(
      this.runtimeUrl,
      this.path('preview', { path, maxBytes }),
    );
  }

  createFolder(
    parentPath: string,
    name: string,
  ): Promise<RuntimeFileCreateFolderResult> {
    return runtimeJson(this.runtimeUrl, this.path('directories'), {
      method: 'POST',
      body: { parentPath, name },
    });
  }

  resolve(path: string): Promise<RuntimeFileResolveResult> {
    return runtimeJson(this.runtimeUrl, this.path('resolve', { path }));
  }

  async write(
    path: string,
    expectedRevision: string,
    content: string | Uint8Array,
  ): Promise<WorkspaceFileWriteResult> {
    // Copy into an ArrayBuffer for fetch compatibility across Node and browsers.
    const body =
      typeof content === 'string' ? content : new Uint8Array(content).buffer;
    const response = await runtimeResponse(
      this.runtimeUrl,
      this.path('content', { path }),
      {
        method: 'PUT',
        body,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Cairnly-File-Revision': expectedRevision,
        },
      },
    );
    return response.json() as Promise<WorkspaceFileWriteResult>;
  }

  read(
    path: string,
    options: { range?: string; signal?: AbortSignal } = {},
  ): Promise<Response> {
    return runtimeResponse(this.runtimeUrl, this.path('content', { path }), {
      signal: options.signal,
      headers: options.range ? { Range: options.range } : {},
    });
  }
}
