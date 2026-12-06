/**
 * Desktop-owned filesystem facade.
 *
 * This file intentionally stays thin: provider selection, local access,
 * OpenSSH access, indexing, and preview classification live in focused
 * modules under `services/filesystem/`.
 */

import { Mutex } from 'async-mutex';

import type {
  WorkspaceFileCreateFolderRequest,
  WorkspaceFileCreateFolderResult,
  WorkspaceFileIndexRequest,
  WorkspaceFileIndexResult,
  WorkspaceFileListRequest,
  WorkspaceFileListResult,
  WorkspaceFilePreviewRequest,
  WorkspaceFilePreviewResult,
  WorkspaceFileResolveRequest,
  WorkspaceFileResolveResult,
  WorkspaceFileWriteRequest,
  WorkspaceFileWriteResult,
} from '../../shared/fs-types.js';
import type { ByteRangeSpec } from '../../shared/cairnly-file-url.js';
import type { SSHService } from '../ssh/service.js';
import type { WorkspaceManager } from '../workspaces/workspace-manager.js';
import { WorkspaceFileIndexCache } from './filesystem/index-cache.js';
import type { FileSystemReadResult } from './filesystem/provider.js';
import { FileSystemProviderRegistry } from './filesystem/registry.js';
import type { WorkspaceRuntimeResolver } from './filesystem/runtime.js';

export class FilesystemService {
  private readonly registry: FileSystemProviderRegistry;
  private readonly indexCache = new WorkspaceFileIndexCache();
  private readonly writeLocks = new Map<string, Mutex>();

  constructor(
    ws: WorkspaceManager,
    sshService: SSHService,
    resolveRuntime?: WorkspaceRuntimeResolver,
  ) {
    this.registry = new FileSystemProviderRegistry(ws, sshService, resolveRuntime);
  }

  listChildren(request: WorkspaceFileListRequest): Promise<WorkspaceFileListResult> {
    return this.registry.providerForScope(request.scope).listChildren(request);
  }

  async createFolder(request: WorkspaceFileCreateFolderRequest): Promise<WorkspaceFileCreateFolderResult> {
    const result = await this.registry.providerForScope(request.scope).createFolder(request);
    if (request.scope.kind === 'workspace') this.invalidateIndex(request.scope.workspaceId);
    return result;
  }

  indexWorkspace(request: WorkspaceFileIndexRequest): Promise<WorkspaceFileIndexResult> {
    const provider = this.registry.providerForScope({
      kind: 'workspace',
      workspaceId: request.workspaceId,
    });
    return this.indexCache.getOrLoad(request, () => provider.indexWorkspace(request));
  }

  previewFile(request: WorkspaceFilePreviewRequest): Promise<WorkspaceFilePreviewResult> {
    return this.registry.providerForScope(request.scope).previewFile(request);
  }

  async writeFile(request: WorkspaceFileWriteRequest): Promise<WorkspaceFileWriteResult> {
    if (request.scope.kind !== 'workspace') {
      throw new Error('File editing is only available inside a workspace.');
    }
    const key = `${request.scope.workspaceId}:${request.path}`;
    let lock = this.writeLocks.get(key);
    if (!lock) {
      lock = new Mutex();
      this.writeLocks.set(key, lock);
    }
    try {
      return await lock.runExclusive(() =>
        this.registry.providerForScope(request.scope).writeFile(request));
    } finally {
      if (!lock.isLocked()) this.writeLocks.delete(key);
    }
  }

  resolvePath(request: WorkspaceFileResolveRequest): Promise<WorkspaceFileResolveResult> {
    return this.registry.providerForScope(request.scope).resolvePath(request);
  }

  openReadStream(
    request: WorkspaceFileResolveRequest,
    range?: ByteRangeSpec,
  ): Promise<FileSystemReadResult> {
    return this.registry.providerForScope(request.scope).openReadStream(request, range);
  }

  invalidateIndex(workspaceId?: string): void {
    this.indexCache.invalidate(workspaceId);
  }
}
