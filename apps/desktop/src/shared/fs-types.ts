import type { WorkspaceFileEntry } from 'cairnly-runtime-bindings';
export type { WorkspaceFileKind, WorkspaceFileEntry, WorkspaceFileMediaKind, WorkspaceFilePreviewResult, WorkspaceFileWriteResult } from 'cairnly-runtime-bindings';

export type FileSystemScope =
  | { kind: 'workspace'; workspaceId: string }
  | { kind: 'ssh-picker'; sessionId: string }
  | { kind: 'local-picker' };

export type WorkspaceFileListRequest = {
  scope: FileSystemScope;
  path?: string;
  includeHidden?: boolean;
  directoriesOnly?: boolean;
  limit?: number;
};

export type WorkspaceFileListResult = {
  scope: FileSystemScope;
  root: string | null;
  path: string;
  parent: string | null;
  entries: WorkspaceFileEntry[];
  truncated: boolean;
};

export type WorkspaceFileCreateFolderRequest = {
  scope: FileSystemScope;
  parentPath: string;
  name: string;
};

export type WorkspaceFileCreateFolderResult = {
  scope: FileSystemScope;
  root: string | null;
  entry: WorkspaceFileEntry;
};

export type WorkspaceFileIndexRequest = {
  workspaceId: string;
  includeHidden?: boolean;
  limit?: number;
};

export type WorkspaceFileIndexResult = {
  workspaceId: string;
  root: string;
  paths: string[];
  source: 'git' | 'filesystem';
  truncated: boolean;
};

export type WorkspaceFilePreviewRequest = {
  scope: FileSystemScope;
  path: string;
  maxBytes?: number;
};

type WorkspaceFileWriteRequestBase = {
  scope: FileSystemScope;
  path: string;
  /** Revision returned by the read that the edit started from. */
  expectedRevision: string;
};

export type WorkspaceFileWriteRequest = WorkspaceFileWriteRequestBase & (
  | { content: string; bytes?: never }
  | { bytes: Uint8Array; content?: never }
);

export type WorkspaceFileResolveRequest = {
  scope: FileSystemScope;
  path: string;
};

export type WorkspaceFileLaunchTarget =
  | { kind: 'local'; path: string }
  | {
      kind: 'ssh';
      host: string;
      user?: string;
      port?: number;
      configAlias?: string;
      remotePath: string;
    };

export type WorkspaceFileResolveResult = {
  path: string;
  root: string | null;
  canReveal: boolean;
  target: WorkspaceFileLaunchTarget;
};
