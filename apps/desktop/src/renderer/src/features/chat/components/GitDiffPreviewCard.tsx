import { useEffect, useMemo, useState } from 'react';
import { ArrowUpRightIcon, FileDiffIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import { Skeleton } from '@/ui/skeleton';
import { cn } from '@/lib/utils';
import { useGitFilePatch } from '@/features/git/hooks/use-git-file-patch';
import { PierreDiffViewer } from '@/features/git/components/PierreDiffViewer';
import type { GitFile } from '@shared/git-types';

type GitDiffPreviewCardProps = {
  workspaceId: string;
  files: GitFile[];
  onReviewGit: () => void;
};

const STATUS_LABELS: Record<GitFile['status'], string> = {
  M: 'M',
  A: 'A',
  D: 'D',
  R: 'R',
  U: 'U',
  '?': '?',
};

const STATUS_CLASSES: Record<GitFile['status'], string> = {
  M: 'text-info border-info/35 bg-info/10',
  A: 'text-success border-success/35 bg-success/10',
  D: 'text-destructive border-destructive/35 bg-destructive/10',
  R: 'text-warning border-warning/35 bg-warning/10',
  U: 'text-destructive border-destructive/35 bg-destructive/10',
  '?': 'text-muted-foreground border-border bg-muted/35',
};

function fileSortKey(file: GitFile): string {
  return `${file.conflicted ? '0' : '1'}:${file.staged ? '0' : '1'}:${file.path}`;
}

export function GitDiffPreviewCard({ workspaceId, files, onReviewGit }: GitDiffPreviewCardProps) {
  const sortedFiles = useMemo(
    () => [...files].sort((a, b) => fileSortKey(a).localeCompare(fileSortKey(b))),
    [files],
  );
  const [selectedPath, setSelectedPath] = useState<string | null>(sortedFiles[0]?.path ?? null);

  useEffect(() => {
    if (sortedFiles.some((file) => file.path === selectedPath)) return;
    setSelectedPath(sortedFiles[0]?.path ?? null);
  }, [selectedPath, sortedFiles]);

  const selectedFile = useMemo(
    () => sortedFiles.find((file) => file.path === selectedPath) ?? sortedFiles[0] ?? null,
    [selectedPath, sortedFiles],
  );
  const { data: patch, isLoading, isError } = useGitFilePatch(
    workspaceId,
    selectedFile?.path ?? null,
    selectedFile?.status ?? '',
    false,
  );

  if (sortedFiles.length === 0) return null;

  return (
    <section className="overflow-hidden rounded-md border border-border/45 bg-card/35">
      <div className="flex min-h-9 items-center gap-2 border-b border-border/40 px-2.5 py-1.5">
        <FileDiffIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            Git diff
          </div>
        </div>
        <span className="shrink-0 text-xs text-muted-foreground">
          {sortedFiles.length} file{sortedFiles.length === 1 ? '' : 's'}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 shrink-0 gap-1 rounded-md px-2 text-xs"
          onClick={onReviewGit}
        >
          Review
          <ArrowUpRightIcon className="h-3 w-3" />
        </Button>
      </div>

      <div className="grid min-h-72 grid-cols-[minmax(0,13rem)_minmax(0,1fr)] overflow-hidden max-md:grid-cols-1">
        <div className="min-h-0 border-r border-border/40 bg-muted/40 max-md:max-h-36 max-md:border-b max-md:border-r-0">
          <div className="flex h-full flex-col overflow-y-auto p-1.5">
            {sortedFiles.map((file) => {
              const selected = file.path === selectedFile?.path;
              return (
                <button
                  key={`${file.status}:${file.path}`}
                  type="button"
                  onClick={() => setSelectedPath(file.path)}
                  className={cn(
                    'flex min-h-7 w-full min-w-0 items-center gap-2 rounded px-1.5 text-left text-xs transition-colors',
                    selected
                      ? 'bg-background text-foreground shadow-xs'
                      : 'text-muted-foreground hover:bg-hover hover:text-foreground',
                  )}
                  title={file.path}
                >
                  <span
                    className={cn(
                      'inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded border px-1 font-mono text-xs font-semibold',
                      STATUS_CLASSES[file.status],
                    )}
                  >
                    {STATUS_LABELS[file.status]}
                  </span>
                  <span className="min-w-0 truncate">{file.path}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="min-h-0 bg-background">
          <div className="h-72 min-h-0 overflow-hidden">
            {isLoading ? (
              <div className="space-y-2 p-3">
                <Skeleton className="h-4 w-56" />
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-4/5" />
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-3/5" />
              </div>
            ) : isError || patch == null ? (
              <div className="flex h-full items-center justify-center p-4 text-xs text-destructive">
                Failed to load diff
              </div>
            ) : patch.trim() === '' ? (
              <div className="flex h-full items-center justify-center p-4 text-xs text-muted-foreground">
                No patch for this file
              </div>
            ) : (
              <PierreDiffViewer
                patch={patch}
                mode="single"
                options={{
                  layout: 'unified',
                  wrap: true,
                  lineDiffType: 'word',
                  expandUnchanged: false,
                }}
                cacheScope={`${workspaceId}:new-chat:${selectedFile?.path ?? ''}`}
              />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
