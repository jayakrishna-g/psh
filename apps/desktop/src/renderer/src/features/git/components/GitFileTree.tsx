/**
 * GitFileTree adapts Git status entries to the same @pierre/trees surface used
 * by the workspace Files sidebar. Git actions live in the shared row menu so
 * selection, keyboard navigation, icons, density, and virtualization stay
 * consistent between the two panels.
 */

import type { GitFile } from '@shared/git-types';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  TreeSurface,
  type TreeContextMenuEntry,
  type TreeSurfaceItem,
} from '@/features/files/components/TreeSurface';
import { gitFileStatus } from '@/features/files/lib/git-status';

type GitFileTreeProps = {
  files: GitFile[];
  selectedFile: GitFile | null;
  onSelect: (file: GitFile) => void;
  onStage?: (file: GitFile) => void;
  onStageMany?: (files: GitFile[]) => void;
  onUnstage?: (file: GitFile) => void;
  onUnstageMany?: (files: GitFile[]) => void;
  onDiscard?: (file: GitFile) => void;
  onDiscardMany?: (files: GitFile[]) => void;
};

type GitTreeFileItem = TreeSurfaceItem & {
  kind: 'file';
  file: GitFile;
};

type GitTreeDirectoryItem = TreeSurfaceItem & {
  kind: 'directory';
  files: GitFile[];
};

type GitTreeItem = GitTreeFileItem | GitTreeDirectoryItem;

const STATUS_LABEL: Record<GitFile['status'], string> = {
  A: 'A',
  D: 'D',
  M: 'M',
  R: 'R',
  U: 'U',
  '?': 'U',
};

function fileStatusLabel(file: GitFile): string {
  if (file.staged && file.unstaged) return 'S M';
  if (file.staged) return 'S';
  return STATUS_LABEL[file.status] ?? file.status;
}

function buildTreeItems(files: GitFile[]): GitTreeItem[] {
  const directoryFiles = new Map<string, GitFile[]>();
  const fileItems: GitTreeFileItem[] = [];

  for (const file of files) {
    const parts = file.path.split('/').filter(Boolean);
    if (parts.length === 0) continue;

    let directoryPath = '';
    for (const part of parts.slice(0, -1)) {
      directoryPath = directoryPath ? `${directoryPath}/${part}` : part;
      const directoryEntries = directoryFiles.get(directoryPath) ?? [];
      directoryEntries.push(file);
      directoryFiles.set(directoryPath, directoryEntries);
    }

    fileItems.push({
      kind: 'file',
      path: file.path,
      file,
      status: gitFileStatus(file),
      decoration: {
        text: fileStatusLabel(file),
        title: fileStatusLabel(file),
      },
    });
  }

  const directoryItems: GitTreeDirectoryItem[] = Array.from(directoryFiles, ([path, entries]) => ({
    kind: 'directory',
    path,
    files: entries,
  }));

  return [...directoryItems, ...fileItems];
}

export function GitFileTree({
  files,
  selectedFile,
  onSelect,
  onStage,
  onStageMany,
  onUnstage,
  onUnstageMany,
  onDiscard,
  onDiscardMany,
}: GitFileTreeProps) {
  const { t } = useTranslation('chat');
  const items = useMemo(() => buildTreeItems(files), [files]);

  return (
    <TreeSurface
      items={items}
      emptyLabel={t('no_changes')}
      initialExpansion="open"
      selectedPath={selectedFile?.path}
      onSelect={(item) => {
        if (item.kind === 'file') onSelect(item.file);
      }}
      renderContextMenu={({ item }) => {
        const stageableFiles = item.kind === 'file'
          ? (item.file.unstaged ? [item.file] : [])
          : item.files.filter((file) => file.unstaged);
        const unstageableFiles = item.kind === 'file'
          ? (item.file.staged ? [item.file] : [])
          : item.files.filter((file) => file.staged);
        const actionFiles = item.kind === 'file' ? [item.file] : item.files;
        const canStage = stageableFiles.length > 0 && Boolean(item.kind === 'file' ? onStage : onStageMany);
        const canUnstage = unstageableFiles.length > 0 && Boolean(item.kind === 'file' ? onUnstage : onUnstageMany);
        const canDiscard = actionFiles.length > 0 && Boolean(item.kind === 'file' ? onDiscard : onDiscardMany);

        const entries: TreeContextMenuEntry[] = [];
        if (canStage) {
          entries.push({
            type: 'item',
            id: 'stage',
            label: item.kind === 'file' ? t('stage_file') : t('stage_folder'),
            onSelect: () => {
              if (item.kind === 'file') onStage?.(item.file);
              else onStageMany?.(stageableFiles);
            },
          });
        }
        if (canUnstage) {
          entries.push({
            type: 'item',
            id: 'unstage',
            label: item.kind === 'file' ? t('unstage_file') : t('unstage_folder'),
            onSelect: () => {
              if (item.kind === 'file') onUnstage?.(item.file);
              else onUnstageMany?.(unstageableFiles);
            },
          });
        }
        if (canDiscard) {
          if (canStage || canUnstage) entries.push({ type: 'separator' });
          entries.push({
            type: 'item',
            id: 'discard',
            label: item.kind === 'file' ? t('discard_file') : t('discard_folder_changes_action'),
            onSelect: () => {
              if (item.kind === 'file') onDiscard?.(item.file);
              else onDiscardMany?.(actionFiles);
            },
          });
        }
        return entries;
      }}
    />
  );
}
