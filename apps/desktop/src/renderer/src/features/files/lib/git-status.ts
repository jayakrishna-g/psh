import type { GitStatus, GitStatusEntry } from '@pierre/trees';
import type { GitFile } from '@shared/git-types';

const STATUS_MAP: Record<string, GitStatus> = {
  M: 'modified',
  A: 'added',
  D: 'deleted',
  R: 'renamed',
  '?': 'untracked',
  U: 'modified',
};

export function gitFileStatus(file: Pick<GitFile, 'status'>): GitStatus {
  return STATUS_MAP[file.status] ?? 'modified';
}

export function gitFilesToTreeStatus(files: Pick<GitFile, 'path' | 'status'>[]): GitStatusEntry[] {
  return files.map((file) => ({
    path: file.path,
    status: gitFileStatus(file),
  }));
}

/** Git actions retain repository paths; Explorer uses Runtime's workspace mapping. */
export function workspaceGitFilesByPath(files: GitFile[]): Map<string, GitFile> {
  const result = new Map<string, GitFile>();
  for (const file of files) {
    const path = file.workspacePath === undefined ? file.path : file.workspacePath;
    if (path !== null) result.set(path, file);
  }
  return result;
}
