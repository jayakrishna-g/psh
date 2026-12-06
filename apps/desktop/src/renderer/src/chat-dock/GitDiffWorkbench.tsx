import { RuntimeGitClient, type GitGraphCommit } from 'cairnly-runtime-bindings/git';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { CommitDiff } from '@/features/git/components/CommitDiff';
import { lazy, Suspense, useState } from 'react';
import type { IDockviewPanelProps } from 'dockview';
import type { GitFile } from '@shared/git-types';
import { useTranslation } from 'react-i18next';
import { Columns2Icon, PilcrowIcon, Rows2Icon, WrapTextIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import type { GitDiffViewOptions } from '@/features/git/components/GitDiffView';
const Diff = lazy(() =>
  import('@/features/git/components/GitDiffView').then((module) => ({
    default: module.GitDiffView,
  })),
);

type WorkbenchParams = { workspaceId: string; paneId?: string; gitFile?: GitFile; gitCommit?: GitGraphCommit; commitPath?: string; repositoryPath?: string };
export function GitDiffWorkbench(props: IDockviewPanelProps<WorkbenchParams>) {
  const { t } = useTranslation("chat");
  const runtimeUrl = useRuntimeUrlForWorkspace(props.params.workspaceId);
  if (!props.params.gitCommit) return <FileDiffWorkbench {...props} />;
  if (!runtimeUrl) return <p className="p-3 text-xs text-muted-foreground">{t("git_ui_reconnect_to_view_this_commit")}</p>;
  return <CommitDiff key={`${runtimeUrl}:${props.params.repositoryPath}:${props.params.gitCommit.hash}:${props.params.commitPath}`}
    client={new RuntimeGitClient(runtimeUrl, props.params.workspaceId, props.params.repositoryPath ?? '.')}
    commit={props.params.gitCommit} path={props.params.commitPath} />;
}

function FileDiffWorkbench({
  params,
}: IDockviewPanelProps<{ workspaceId: string; paneId?: string; gitFile?: GitFile }>) {
  const { t } = useTranslation('chat');
  const [options, setOptions] = useState<GitDiffViewOptions>({
    layout: 'stacked',
    fullContext: false,
    wrap: true,
    lineDiffType: 'word-alt',
  });
  if (!params.gitFile) {
    return <div className="flex h-full items-center justify-center p-8 text-xs text-muted-foreground" data-git-diff-workbench>{t('no_changes')}</div>;
  }
  return (
    <div className="flex h-full min-h-0 flex-col" data-git-diff-workbench>
      <div className="workbench-content-header">
        <span
          className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
          title={params.gitFile?.path}
        >
          {params.gitFile?.path}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          title={t('side_by_side')}
          aria-label={t('side_by_side')}
          aria-pressed={options.layout === 'split'}
          onClick={() =>
            setOptions((current) => ({
              ...current,
              layout: current.layout === 'split' ? 'stacked' : 'split',
            }))
          }
        >
          {options.layout === 'split' ? (
            <Columns2Icon size="1em" aria-hidden />
          ) : (
            <Rows2Icon size="1em" aria-hidden />
          )}
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          title={t('toggle_word_diff')}
          aria-label={t('toggle_word_diff')}
          aria-pressed={options.lineDiffType !== 'none'}
          onClick={() =>
            setOptions((current) => ({
              ...current,
              lineDiffType:
                current.lineDiffType === 'none' ? 'word-alt' : 'none',
            }))
          }
        >
          <PilcrowIcon size="1em" aria-hidden />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          title={t('toggle_word_wrap')}
          aria-label={t('toggle_word_wrap')}
          aria-pressed={options.wrap}
          onClick={() =>
            setOptions((current) => ({ ...current, wrap: !current.wrap }))
          }
        >
          <WrapTextIcon size="1em" aria-hidden />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 px-1 text-xs"
          title={t('show_full_file_context')}
          aria-pressed={options.fullContext}
          onClick={() =>
            setOptions((current) => ({
              ...current,
              fullContext: !current.fullContext,
            }))
          }
        >
          {t('full_file')}
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        <Suspense
          fallback={<div className="p-2 text-xs">{t('loading_files')}</div>}
        >
          <Diff
            workspaceId={params.workspaceId}
            paneId={params.paneId}
            selectedFile={params.gitFile ?? null}
            comparisonRef="HEAD"
            options={options}
          />
        </Suspense>
      </div>
    </div>
  );
}
