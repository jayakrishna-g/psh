import { Readable } from 'node:stream';
import { WORKSPACE_FILES_UNAVAILABLE } from '../../../shared/filesystem-errors.js';
import { markIssueReported } from '../../issues/reported-error.js';
import {
  RuntimeFilesystemClient,
  isRuntimeError,
} from 'cairnly-runtime-bindings/node';
import type {
  WorkspaceFileCreateFolderRequest,
  WorkspaceFileIndexRequest,
  WorkspaceFileListRequest,
  WorkspaceFilePreviewRequest,
  WorkspaceFileResolveRequest,
  WorkspaceFileResolveResult,
  WorkspaceFileWriteRequest,
  WorkspaceFileLaunchTarget,
} from '../../../shared/fs-types.js';
import type { ByteRangeSpec } from '../../../shared/cairnly-file-url.js';
import {
  FsNotFoundError,
  FsOutsideRootError,
  FsRangeNotSatisfiableError,
} from './errors.js';
import type { FileSystemProvider, FileSystemReadResult } from './provider.js';

export type WorkspaceRuntimeResolver = (workspaceId: string) => Promise<{
  connected: boolean;
  runtimeUrl: string | null;
}>;

/** Electron retains native launch metadata; Runtime is the only file authority. */
export class RuntimeFileSystemProvider implements FileSystemProvider {
  constructor(
    readonly root: string,
    private readonly workspaceId: string,
    private readonly resolveRuntime: WorkspaceRuntimeResolver,
    private readonly launchTarget:
      | Omit<Extract<WorkspaceFileLaunchTarget, { kind: 'ssh' }>, 'remotePath'>
      | { kind: 'local' },
  ) {}

  private async client(): Promise<RuntimeFilesystemClient> {
    const session = await this.resolveRuntime(this.workspaceId);
    if (!session.connected || !session.runtimeUrl) {
      throw new Error(
        'Workspace Runtime is disconnected. Reconnect to access files.',
      );
    }
    return new RuntimeFilesystemClient(session.runtimeUrl, this.workspaceId);
  }

  async listChildren(request: WorkspaceFileListRequest) {
    const { path, includeHidden, directoriesOnly, limit } = request;
    return {
      ...(await this.readListing((client) =>
        client.listChildren({ path, includeHidden, directoriesOnly, limit }))),
      scope: request.scope,
    };
  }

  async indexWorkspace(request: WorkspaceFileIndexRequest) {
    const { includeHidden, limit } = request;
    return {
      ...(await this.readListing((client) => client.index({ includeHidden, limit }))),
      workspaceId: this.workspaceId,
    };
  }

  private async readListing<T>(read: (client: RuntimeFilesystemClient) => Promise<T>): Promise<T> {
    try {
      return await read(await this.client());
    } catch (error) {
      if (error instanceof Error && (
        error.name === 'NetworkError' || error.name === 'TimeoutError'
        || error.message === 'Workspace Runtime is disconnected. Reconnect to access files.'
      )) {
        // Listings are retried and displayed by the file UI. The generic IPC
        // handler still logs the original cause, but must not leave a global
        // banner behind after a background read recovers. Writes stay unchanged.
        const unavailable = new Error(WORKSPACE_FILES_UNAVAILABLE, { cause: error });
        // electron-log's IPC serializer keeps stack, but omits Error.cause.
        unavailable.stack += `\nCaused by: ${error.stack ?? error.message}`;
        throw markIssueReported(unavailable);
      }
      throw error;
    }
  }

  async createFolder(request: WorkspaceFileCreateFolderRequest) {
    return {
      ...(await (
        await this.client()
      ).createFolder(request.parentPath, request.name)),
      scope: request.scope,
    };
  }

  async previewFile(request: WorkspaceFilePreviewRequest) {
    return (await this.client()).preview(request.path, request.maxBytes);
  }

  async writeFile(request: WorkspaceFileWriteRequest) {
    return (await this.client()).write(
      request.path,
      request.expectedRevision,
      request.content ?? request.bytes,
    );
  }

  async resolvePath(
    request: WorkspaceFileResolveRequest,
  ): Promise<WorkspaceFileResolveResult> {
    const result = await (await this.client()).resolve(request.path);
    return {
      path: result.path,
      root: result.root,
      canReveal: this.launchTarget.kind === 'local',
      target:
        this.launchTarget.kind === 'local'
          ? { kind: 'local', path: result.absolutePath }
          : { ...this.launchTarget, remotePath: result.absolutePath },
    };
  }

  async openReadStream(
    request: WorkspaceFileResolveRequest,
    range?: ByteRangeSpec,
  ): Promise<FileSystemReadResult> {
    const header = range
      ? range.suffix !== undefined
        ? `bytes=-${range.suffix}`
        : `bytes=${range.start ?? 0}-${range.end ?? ''}`
      : undefined;
    const controller = new AbortController();
    let response: Response;
    try {
      response = await (
        await this.client()
      ).read(request.path, { range: header, signal: controller.signal });
    } catch (error) {
      if (isRuntimeError(error)) {
        if (error.status === 403) throw new FsOutsideRootError(error.message);
        if (error.status === 404 || error.status === 400)
          throw new FsNotFoundError(error.message);
        if (error.status === 416) {
          const details = error.details as { size?: number } | undefined;
          throw new FsRangeNotSatisfiableError(details?.size ?? 0);
        }
      }
      throw error;
    }
    if (!response.body) {
      controller.abort();
      throw new Error('Runtime returned an empty file stream.');
    }
    const contentRange = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
      response.headers.get('content-range') ?? '',
    );
    const length = response.headers.get('content-length');
    const size = contentRange
      ? Number(contentRange[3])
      : length === null
        ? NaN
        : Number(length);
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      (response.status === 206 &&
        (!contentRange ||
          Number(contentRange[1]) > Number(contentRange[2]) ||
          Number(contentRange[2]) >= size))
    ) {
      controller.abort();
      throw new Error('Runtime returned invalid file metadata.');
    }
    const stream = Readable.fromWeb(
      response.body as import('node:stream/web').ReadableStream<Uint8Array>,
    );
    stream.once('close', () => controller.abort());
    return {
      stream,
      size,
      mime: response.headers.get('content-type') ?? 'application/octet-stream',
      acceptRanges: true,
      rangeApplied: response.status === 206,
      start: contentRange ? Number(contentRange[1]) : 0,
      end: contentRange ? Number(contentRange[2]) : Math.max(0, size - 1),
    };
  }
}
