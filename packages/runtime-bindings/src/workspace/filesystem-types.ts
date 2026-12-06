/** Runtime filesystem contract v1. Paths are relative to the registered workspace. */
export type WorkspaceFileKind = 'file' | 'directory';

export type WorkspaceFileEntry = {
  name: string;
  path: string;
  kind: WorkspaceFileKind;
  sizeBytes?: number;
  mtimeMs?: number;
  hidden?: boolean;
  /** Git ignore status, when available from the workspace host. */
  gitIgnored?: boolean;
  /** A reserved .git metadata path, including its descendants and gitfiles. */
  gitMetadata?: boolean;
};

export type WorkspaceFileMediaKind =
  | 'markdown'
  | 'image'
  | 'pdf'
  | 'audio'
  | 'video'
  | 'html'
  | 'pptx'
  | 'spreadsheet';

export type WorkspaceFilePreviewResult = {
  path: string;
  kind:
    | 'text'
    | 'binary'
    | 'large'
    | 'directory'
    | 'missing'
    | WorkspaceFileMediaKind;
  /** Inline content — only for text + markdown (media bytes come via cairnly-file://). */
  content?: string;
  /** Content-derived revision for conflict-safe text writes. */
  revision?: string;
  sizeBytes?: number;
  /** Content-Type, set for media kinds. */
  mime?: string;
  truncated?: boolean;
  error?: string;
};

export type WorkspaceFileWriteResult =
  | {
      status: 'saved';
      path: string;
      revision: string;
      sizeBytes: number;
      mtimeMs?: number;
    }
  | {
      status: 'conflict';
      path: string;
      currentRevision: string;
    };

export type RuntimeFileListResult = {
  root: string;
  path: string;
  parent: string | null;
  entries: WorkspaceFileEntry[];
  truncated: boolean;
};
export type RuntimeFileIndexResult = {
  root: string;
  paths: string[];
  source: 'git' | 'filesystem';
  truncated: boolean;
};
export type RuntimeFileCreateFolderResult = {
  root: string;
  entry: WorkspaceFileEntry;
};
export type RuntimeFileResolveResult = {
  root: string;
  path: string;
  absolutePath: string;
};
export type RuntimeFilesystemCapabilities = {
  version: 1;
  maxWriteBytes: number;
  ranges: boolean;
  revision: 'sha256';
};

export type WorkspaceContentMatch = {
  line: number;
  column: number;
  text: string;
  start: number;
  end: number;
};
export type WorkspaceContentSearchResult = {
  files: { path: string; matches: WorkspaceContentMatch[] }[];
  count: number;
  truncated: boolean;
  skippedFiles: number;
};
