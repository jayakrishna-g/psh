import type { Readable } from 'node:stream';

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
} from '../../../shared/fs-types.js';
import type { ByteRangeSpec } from '../../../shared/cairnly-file-url.js';

/** A streamed byte read, optionally a sub-range (local only honors ranges). */
export type FileSystemReadResult = {
  stream: Readable;
  size: number;
  mime: string;
  /** Whether this provider supports range requests at all (local: yes, ssh: no). */
  acceptRanges: boolean;
  /** Whether THIS response is a partial (206) range. */
  rangeApplied: boolean;
  start: number;
  end: number;
};

export interface FileSystemProvider {
  readonly root: string | null;
  createFolder(request: WorkspaceFileCreateFolderRequest): Promise<WorkspaceFileCreateFolderResult>;
  listChildren(request: WorkspaceFileListRequest): Promise<WorkspaceFileListResult>;
  indexWorkspace(request: WorkspaceFileIndexRequest): Promise<WorkspaceFileIndexResult>;
  previewFile(request: WorkspaceFilePreviewRequest): Promise<WorkspaceFilePreviewResult>;
  writeFile(request: WorkspaceFileWriteRequest): Promise<WorkspaceFileWriteResult>;
  resolvePath(request: WorkspaceFileResolveRequest): Promise<WorkspaceFileResolveResult>;
  /** Stream a file's bytes for the `cairnly-file://` protocol (reuses sandbox guards). */
  openReadStream(request: WorkspaceFileResolveRequest, range?: ByteRangeSpec): Promise<FileSystemReadResult>;
}
