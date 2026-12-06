import { createReadStream } from 'node:fs';
import { mkdir, opendir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

import writeFileAtomic from 'write-file-atomic';

import type {
  WorkspaceFileCreateFolderRequest,
  WorkspaceFileCreateFolderResult,
  WorkspaceFileEntry,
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
} from '../../../shared/fs-types.js';
import type { ByteRangeSpec } from '../../../shared/cairnly-file-url.js';
import {
  FsIsDirectoryError,
  FsNotFoundError,
  FsOutsideRootError,
  FsRangeNotSatisfiableError,
} from './errors.js';
import { classifyByExtension, mimeForPath } from './mime.js';
import type { FileSystemProvider, FileSystemReadResult } from './provider.js';
import {
  isInsideOrEqual,
  localPublicPath,
  normalizeLocalPath,
  resolveWithinRoot,
  sortFileEntries,
} from './path-utils.js';
import { classifyPreviewBuffer, DEFAULT_PREVIEW_MAX_BYTES } from './preview.js';
import {
  assertWorkspaceFileWriteSize,
  isWorkspaceFileRevision,
  workspaceFileWriteBuffer,
  workspaceFileRevision,
} from './revision.js';

const DEFAULT_CHILD_LIMIT = 5_000;

function normalizeFolderName(name: string): string {
  const value = name.trim();
  if (!value) throw new Error('Folder name is required.');
  if (value === '.' || value === '..' || value.includes('/') || value.includes('\\')) {
    throw new Error('Folder name cannot contain path separators.');
  }
  if (value.includes('\0')) throw new Error('Folder name cannot contain null bytes.');
  return value;
}

export class LocalFileSystemProvider implements FileSystemProvider {
  readonly root: string | null;

  constructor(root?: string | null) {
    this.root = root ? normalizeLocalPath(root) : null;
  }

  private resolveRequestPath(requestedPath?: string): string {
    if (this.root) return resolveWithinRoot(this.root, requestedPath);
    return normalizeLocalPath(requestedPath);
  }

  private publicPath(target: string): string {
    return localPublicPath(this.root, target);
  }

  async createFolder(request: WorkspaceFileCreateFolderRequest): Promise<WorkspaceFileCreateFolderResult> {
    const parent = this.resolveRequestPath(request.parentPath);
    const parentStat = await stat(parent);
    if (!parentStat.isDirectory()) throw new Error('Parent path is not a folder.');

    const name = normalizeFolderName(request.name);
    const target = path.join(parent, name);
    await mkdir(target);
    const entryStat = await stat(target);

    return {
      scope: request.scope,
      root: this.root,
      entry: {
        name,
        path: this.publicPath(target),
        kind: 'directory',
        sizeBytes: entryStat.size,
        mtimeMs: entryStat.mtimeMs,
        hidden: name.startsWith('.'),
      },
    };
  }

  async listChildren(request: WorkspaceFileListRequest): Promise<WorkspaceFileListResult> {
    const includeHidden = request.includeHidden === true;
    const limit = request.limit ?? DEFAULT_CHILD_LIMIT;
    const target = this.resolveRequestPath(request.path);
    const targetStat = await stat(target);
    if (!targetStat.isDirectory()) {
      return {
        scope: request.scope,
        root: this.root,
        path: this.publicPath(target),
        parent: null,
        entries: [],
        truncated: false,
      };
    }

    const entries: WorkspaceFileEntry[] = [];
    let truncated = false;
    const dir = await opendir(target);
    try {
      for await (const dirent of dir) {
        if (!includeHidden && dirent.name.startsWith('.')) continue;
        const kind = dirent.isDirectory() ? 'directory' : 'file';
        if (request.directoriesOnly && kind !== 'directory') continue;
        const fullPath = path.join(target, dirent.name);
        let sizeBytes: number | undefined;
        let mtimeMs: number | undefined;
        try {
          const entryStat = await stat(fullPath);
          sizeBytes = entryStat.size;
          mtimeMs = entryStat.mtimeMs;
        } catch {
          // Skip stat details for entries that disappear during browsing.
        }
        entries.push({
          name: dirent.name,
          path: this.publicPath(fullPath),
          kind,
          sizeBytes,
          mtimeMs,
          hidden: dirent.name.startsWith('.'),
        });
        if (entries.length >= limit) {
          truncated = true;
          break;
        }
      }
    } finally {
      await dir.close().catch(() => {});
    }

    const isAtRoot = this.root ? path.resolve(target) === path.resolve(this.root) : path.resolve(target) === path.parse(target).root;
    return {
      scope: request.scope,
      root: this.root,
      path: this.publicPath(target),
      parent: isAtRoot ? null : this.publicPath(path.dirname(target)),
      entries: sortFileEntries(entries),
      truncated,
    };
  }

  async indexWorkspace(_request: WorkspaceFileIndexRequest): Promise<WorkspaceFileIndexResult> {
    throw new Error('Workspace indexing is owned by Runtime.');
  }

  async previewFile(request: WorkspaceFilePreviewRequest): Promise<WorkspaceFilePreviewResult> {
    const target = this.resolveRequestPath(request.path);
    const publicPath = this.publicPath(target);
    let fileStat;
    try {
      fileStat = await stat(target);
    } catch (error) {
      return {
        path: publicPath,
        kind: 'missing',
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (fileStat.isDirectory()) {
      return { path: publicPath, kind: 'directory', sizeBytes: fileStat.size };
    }
    // Media (image/pdf/audio/video/pptx) is classified by extension and served
    // via cairnly-file://, so don't read its bytes here (and don't mislabel a large
    // image as 'large'). Markdown still reads inline content (size-capped).
    const media = classifyByExtension(publicPath);
    if (media && media.kind !== 'markdown') {
      return { path: publicPath, kind: media.kind, mime: media.mime, sizeBytes: fileStat.size };
    }
    const maxBytes = request.maxBytes ?? DEFAULT_PREVIEW_MAX_BYTES;
    if (fileStat.size > maxBytes) {
      return { path: publicPath, kind: 'large', sizeBytes: fileStat.size, truncated: true };
    }
    const buffer = await readFile(target);
    const result = classifyPreviewBuffer({
      path: publicPath,
      buffer,
      sizeBytes: fileStat.size,
      maxBytes,
    });
    if (media?.kind === 'markdown' && result.kind === 'text') {
      return {
        ...result,
        kind: 'markdown',
        mime: media.mime,
        revision: workspaceFileRevision(buffer),
      };
    }
    return result.kind === 'text'
      ? { ...result, revision: workspaceFileRevision(buffer) }
      : result;
  }

  async writeFile(request: WorkspaceFileWriteRequest): Promise<WorkspaceFileWriteResult> {
    if (!this.root) throw new FsOutsideRootError('Cannot write without a workspace root');
    if (!isWorkspaceFileRevision(request.expectedRevision)) {
      throw new Error('A valid expected file revision is required.');
    }
    assertWorkspaceFileWriteSize(request);

    let target: string;
    try {
      target = this.resolveRequestPath(request.path);
    } catch (error) {
      throw new FsOutsideRootError(error instanceof Error ? error.message : String(error));
    }
    const publicPath = this.publicPath(target);

    let realTarget: string;
    let realRoot: string;
    try {
      [realTarget, realRoot] = await Promise.all([realpath(target), realpath(this.root)]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new FsNotFoundError(`File not found: ${request.path}`);
      }
      throw error;
    }
    if (!isInsideOrEqual(realRoot, realTarget)) {
      throw new FsOutsideRootError(`Path is outside the workspace root: ${request.path}`);
    }

    const currentStat = await stat(realTarget);
    if (!currentStat.isFile()) throw new FsIsDirectoryError(`Not a file: ${request.path}`);
    const current = await readFile(realTarget);
    const currentRevision = workspaceFileRevision(current);
    if (currentRevision !== request.expectedRevision) {
      return { status: 'conflict', path: publicPath, currentRevision };
    }

    const next = workspaceFileWriteBuffer(request);
    await writeFileAtomic(realTarget, next, { fsync: true });
    const savedStat = await stat(realTarget);
    return {
      status: 'saved',
      path: publicPath,
      revision: workspaceFileRevision(next),
      sizeBytes: savedStat.size,
      mtimeMs: savedStat.mtimeMs,
    };
  }

  async openReadStream(
    request: WorkspaceFileResolveRequest,
    range?: ByteRangeSpec,
  ): Promise<FileSystemReadResult> {
    // Defense-in-depth: rootless providers (the local-picker scope) have no
    // sandbox; refuse to stream them. The protocol handler also gates on scope.
    if (!this.root) throw new FsOutsideRootError('Cannot stream without a workspace root');

    let target: string;
    try {
      target = this.resolveRequestPath(request.path);
    } catch (error) {
      throw new FsOutsideRootError(error instanceof Error ? error.message : String(error));
    }

    // The lexical guard above (resolveWithinRoot) can be defeated by an in-root
    // symlink that points outside the root. Since we stream RAW bytes of any
    // file type, resolve symlinks and re-check containment against the real
    // root before reading — matching the SSH provider's realpath-then-commonpath.
    let realTarget: string;
    let realRoot: string;
    try {
      realTarget = await realpath(target);
      realRoot = await realpath(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new FsNotFoundError(`File not found: ${request.path}`);
      }
      throw error;
    }
    if (!isInsideOrEqual(realRoot, realTarget)) {
      throw new FsOutsideRootError(`Path is outside the workspace root: ${request.path}`);
    }

    let fileStat;
    try {
      fileStat = await stat(realTarget);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new FsNotFoundError(`File not found: ${request.path}`);
      }
      throw error;
    }
    if (fileStat.isDirectory()) throw new FsIsDirectoryError(`Not a file: ${request.path}`);

    const size = fileStat.size;
    const mime = mimeForPath(request.path);
    let start = 0;
    let end = size > 0 ? size - 1 : 0;
    let rangeApplied = false;
    if (range && size === 0) throw new FsRangeNotSatisfiableError(size);
    if (range && size > 0) {
      if (range.suffix != null) {
        start = Math.max(0, size - range.suffix);
        end = size - 1;
      } else {
        start = range.start ?? 0;
        end = range.end != null ? Math.min(range.end, size - 1) : size - 1;
      }
      if (start > end || start >= size) throw new FsRangeNotSatisfiableError(size);
      rangeApplied = true;
    }

    const stream = size > 0 ? createReadStream(realTarget, { start, end }) : Readable.from([]);
    return { stream, size, mime, acceptRanges: true, rangeApplied, start, end };
  }

  async resolvePath(request: WorkspaceFileResolveRequest): Promise<WorkspaceFileResolveResult> {
    const target = this.resolveRequestPath(request.path);
    return {
      path: this.publicPath(target),
      root: this.root,
      canReveal: true,
      target: {
        kind: 'local',
        path: target,
      },
    };
  }
}
