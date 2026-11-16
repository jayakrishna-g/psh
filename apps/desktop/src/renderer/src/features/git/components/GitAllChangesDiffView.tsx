import { useTranslation } from 'react-i18next';
import { Skeleton } from '@/ui/skeleton';
import { useGitAllChangesPatch } from '@/features/git/hooks/use-git-all-changes-patch';
import { PierreDiffViewer } from './PierreDiffViewer';

type GitAllChangesDiffViewProps = {
  workspaceId: string;
};

export function GitAllChangesDiffView({ workspaceId }: GitAllChangesDiffViewProps) {
  const { t } = useTranslation('chat');
  const { data: allChangesPatch, isLoading: allChangesLoading } = useGitAllChangesPatch(
    workspaceId,
    true,
  );

  if (allChangesLoading) {
    return (
      <div className="space-y-2 p-4">
        <Skeleton className="h-4 w-48" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-4/5" />
      </div>
    );
  }

  if (allChangesPatch?.tooLarge) {
    return <LargeDiffSummary summary={allChangesPatch} />;
  }

  if (allChangesPatch?.patch) {
    return (
      <PierreDiffViewer
        key={`${workspaceId}:${allChangesPatch.fileCount}:${allChangesPatch.sizeBytes}`}
        patch={allChangesPatch.patch}
        mode="multi"
        options={{
          layout: 'unified',
          wrap: true,
          lineDiffType: 'word',
          expandUnchanged: false,
        }}
        cacheScope={`${workspaceId}:all`}
        className="h-full min-h-0"
      />
    );
  }

  return (
    <div className="flex h-full items-center justify-center p-8 text-xs text-muted-foreground">
      {t('no_changes')}
    </div>
  );
}

function LargeDiffSummary({ summary }: { summary: { sizeBytes: number; fileCount: number } }) {
  const { t } = useTranslation('chat');
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
      <p className="text-sm font-medium">{t('diff_large')}</p>
      <p className="max-w-sm text-xs text-muted-foreground">
        {t('diff_large_desc', {
          size: Math.round(summary.sizeBytes / 1024),
          count: summary.fileCount,
        })}
      </p>
    </div>
  );
}
