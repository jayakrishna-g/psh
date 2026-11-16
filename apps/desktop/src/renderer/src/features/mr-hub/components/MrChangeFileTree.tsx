import { useMemo } from 'react';
import type { FileTreeRowDecoration, GitStatus } from '@pierre/trees';
import {
  TreeSurface,
  type TreeSurfaceItem,
} from '@/features/files/components/TreeSurface';
import { Badge } from '@/ui/badge';
import { Separator } from '@/ui/separator';
import type { MergeRequestChange } from '../types';
import {
  changeDisplayPath,
  changeStatus,
  countDiffLineStats,
} from '../lib/mr-diff-config';

type MrChangeFileTreeProps = {
  changes: MergeRequestChange[];
  selectedPath: string | null;
  onSelect: (path: string) => void;
};

type MrTreeItem = TreeSurfaceItem & {
  kind: 'file';
  change: MergeRequestChange;
};

const PIERRE_GIT_STATUS: Record<'A' | 'D' | 'M' | 'R', GitStatus> = {
  A: 'added',
  D: 'deleted',
  M: 'modified',
  R: 'renamed',
};

function lineStatsDecoration(
  change: MergeRequestChange,
): FileTreeRowDecoration | null {
  const stats = countDiffLineStats(change.diff);
  if (stats.additions === 0 && stats.deletions === 0) return null;
  const text = [
    stats.additions > 0 ? `+${stats.additions}` : '',
    stats.deletions > 0 ? `-${stats.deletions}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return {
    text,
    title: `${stats.additions} added, ${stats.deletions} removed`,
  };
}

function buildTreeItems(changes: MergeRequestChange[]): MrTreeItem[] {
  return changes.map((change) => ({
    kind: 'file',
    path: changeDisplayPath(change),
    change,
    status: PIERRE_GIT_STATUS[changeStatus(change)],
    decoration: lineStatsDecoration(change),
  }));
}

export function MrChangeFileTree({
  changes,
  selectedPath,
  onSelect,
}: MrChangeFileTreeProps) {
  const items = useMemo(() => buildTreeItems(changes), [changes]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center px-2.5 py-1.5">
        <Badge variant="secondary" className="text-xs uppercase tracking-wide">
          {changes.length} {changes.length === 1 ? 'file' : 'files'}
        </Badge>
      </div>
      <Separator />
      <div className="min-h-0 flex-1">
        <TreeSurface
          items={items}
          emptyLabel="No changed files"
          initialExpansion="open"
          selectedPath={selectedPath}
          onSelect={(item) => onSelect(item.path)}
        />
      </div>
    </div>
  );
}
