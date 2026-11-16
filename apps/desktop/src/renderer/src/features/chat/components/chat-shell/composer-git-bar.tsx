import {
  GitBranch,
  ChevronDownIcon,
  FileDiffIcon,
  GitMergeIcon,
  GitPullRequestArrowIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  LoaderIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useCallback, useEffect, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { useGitResource } from '@/features/git/hooks/use-git-resource';
import { subscribeGitChanges } from '@/features/git/state/git-live';
import { useCheckoutBranch } from '@/features/git/hooks/use-git-branches';
import { describeCheckoutFailure } from '@/features/git/lib/checkout-feedback';
import { repositoryDisplayName } from '@/features/git/lib/repository-name';
import { workspaceRepositoryQuery } from '@/features/workspace/hooks/use-workspaces';
import { repositoryStateFor } from '@/features/workspace/lib/repository-state';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { desktopStreamManager } from '@/lib/desktop-stream-manager';
import { notify } from '@/features/notifications/notification-toast';

/** The open merge request for the island's branch (see ComposerGitIsland). */
export type ComposerGitMergeRequest = {
  iid: number;
  title: string;
  /** Further open MRs from the same branch. */
  others: number;
  /** GitLab's status for the MR's latest pipeline, when it has one. */
  pipelineStatus: string | null;
  /** GitLab's state (opened, merged, closed, locked) and whether it is a draft. */
  state?: string;
  draft?: boolean;
  onOpen: () => void;
};

/**
 * T3 Code's pull request glyphs and tones (pullRequestIcons.tsx), by state,
 * through the theme's own status colors: open green, draft grey, closed red,
 * merged violet.
 */
const MR_PRESENTATION = {
  open: { Icon: GitPullRequestArrowIcon, tone: 'text-success' },
  draft: { Icon: GitPullRequestDraftIcon, tone: 'text-muted-foreground' },
  closed: { Icon: GitPullRequestClosedIcon, tone: 'text-destructive' },
  merged: { Icon: GitMergeIcon, tone: 'text-workspace-violet' },
} as const;

export function mergeRequestKind(mr: Pick<ComposerGitMergeRequest, 'state' | 'draft'>): keyof typeof MR_PRESENTATION {
  if (mr.state === 'merged') return 'merged';
  if (mr.state === 'closed' || mr.state === 'locked') return 'closed';
  return mr.draft ? 'draft' : 'open';
}

export type ComposerGitBarProps = {
  workspaceId: string;
  enabled?: boolean;
  fallbackBranch?: string | null;
  onReviewGit?: () => void;
  compact?: boolean;
  mergeRequest?: ComposerGitMergeRequest | null;
};

const STATUS_ORDER = ['M', 'A', 'D', 'R', '?', 'U'] as const;

type PipelineTone = 'passed' | 'failed' | 'running' | 'other';

const PIPELINE_DOTS: Record<PipelineTone, string> = {
  passed: 'bg-success',
  failed: 'bg-destructive',
  running: 'bg-warning motion-safe:animate-pulse',
  other: 'bg-muted-foreground/60',
};

export function pipelineTone(status: string): PipelineTone {
  switch (status.toLowerCase()) {
    case 'success':
    case 'passed':
      return 'passed';
    case 'failed':
      return 'failed';
    case 'running':
    case 'pending':
    case 'created':
    case 'preparing':
    case 'scheduled':
    case 'waiting_for_resource':
      return 'running';
    default:
      return 'other';
  }
}

export function ComposerGitBar({
  workspaceId,
  enabled = true,
  fallbackBranch = null,
  onReviewGit,
  compact = false,
  mergeRequest = null,
}: ComposerGitBarProps) {
  const { t } = useTranslation('chat');
  const queryClient = useQueryClient();
  const visible = useConversationVisible();
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  useEffect(() => {
    if (!enabled || !visible || !runtimeUrl) return;
    return subscribeGitChanges(queryClient, workspaceId, runtimeUrl,
      listener => desktopStreamManager.watchWorkspaceFiles(workspaceId, runtimeUrl, listener));
  }, [enabled, visible, runtimeUrl, workspaceId, queryClient]);
  // The shared filesystem stream refreshes status promptly; polling recovers missed events.
  const statusQuery = useGitResource(workspaceId, 'status', enabled, 60_000);
  const gitStatus = statusQuery.data ?? null;
  const gitStatusError = statusQuery.error;
  // A failed read shows here, where the status lives; the failure itself is
  // kept for Developer → Issues rather than raised as a toast.
  const statusUnavailable = Boolean(gitStatusError);
  const branchInfo = gitStatus;
  const statusBranchName = gitStatus?.branch ?? '';
  const branchesQuery = useGitResource(workspaceId, 'branches', false);
  const branches = branchesQuery.data;
  const branchesRefreshing = branchesQuery.isFetching;
  const refetchBranches = branchesQuery.refetch;
  const checkoutBranch = useCheckoutBranch(workspaceId).mutateAsync;
  const repositoryQuery = useQuery({
    ...workspaceRepositoryQuery([workspaceId], runtimeUrl),
    enabled: enabled && visible && Boolean(runtimeUrl),
  });
  const repository = repositoryDisplayName(
    repositoryStateFor(repositoryQuery.data, workspaceId, runtimeUrl)?.identity,
  );

  const handleBranchMenuOpenChange = useCallback((open: boolean) => {
    if (open && gitStatus?.is_repo) void refetchBranches();
  }, [gitStatus?.is_repo, refetchBranches]);

  const handleCheckout = useCallback(async (branch: string) => {
    try {
      await checkoutBranch(branch);
      await refetchBranches();
    } catch (error) {
      const feedback = describeCheckoutFailure(error, t('git_ui_checkout_blocked_by_local_changes'));
      notify[feedback.tone](feedback.message);
    }
  }, [checkoutBranch, refetchBranches, t]);

  const useFallbackBranch = Boolean(fallbackBranch) && (
    gitStatus == null ||
    Boolean(gitStatusError)
  );
  const branchName = branchInfo?.branch === statusBranchName
    ? branchInfo.branch
    : statusBranchName || (useFallbackBranch ? fallbackBranch ?? '' : '');
  const isRepository = gitStatus?.is_repo === true || useFallbackBranch;
  const branchOptions = useMemo(() => {
    const options = new Set<string>();
    if (branchName) options.add(branchName);
    for (const branch of branches?.branches ?? []) options.add(branch);
    return Array.from(options);
  }, [branchName, branches?.branches]);
  const changedFiles = gitStatus?.files ?? [];
  const changedCount = changedFiles.length;
  const diffStats = gitStatus?.diffStats;
  const additions = diffStats?.additions ?? 0;
  const deletions = diffStats?.deletions ?? 0;
  const conflictedCount = changedFiles.filter((file) => file.conflicted).length;
  const ahead = branchInfo?.branch === branchName ? (branchInfo.ahead ?? 0) : gitStatus?.ahead ?? 0;
  const behind = branchInfo?.branch === branchName ? (branchInfo.behind ?? 0) : gitStatus?.behind ?? 0;
  const statusParts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const file of changedFiles) {
      counts.set(file.status, (counts.get(file.status) ?? 0) + 1);
    }
    return STATUS_ORDER
      .map((status) => ({ status, count: counts.get(status) ?? 0 }))
      .filter((part) => part.count > 0);
  }, [changedFiles]);

  if (!enabled) return null;
  if (!statusUnavailable && (!isRepository || !branchName)) return null;

  const pipeline = mergeRequest?.pipelineStatus ? pipelineTone(mergeRequest.pipelineStatus) : null;

  return (
    <div className={cn(
      'flex min-w-0 items-center gap-1.5',
      compact ? 'min-h-7 px-1' : 'min-h-8 rounded-(--radius) border border-border/50 bg-background px-2 py-1 shadow-[0_2px_12px_hsl(0_0%_0%/0.04),0_1px_3px_hsl(0_0%_0%/0.03)] transition-[border-color,box-shadow] duration-150 ease-out motion-reduce:transition-none dark:border-border/40 dark:shadow-[0_6px_20px_-4px_hsl(0_0%_0%/0.28),0_2px_4px_hsl(0_0%_0%/0.25),inset_0_1px_0_hsl(0_0%_100%/0.03)]',
    )} data-composer-git-island>
      {/* T3 Code's bottom bar: the repository and the branch's merge request on
          the left with the pipeline and change counts; the branch at the right. */}
      {repository && (
        <span
          className={cn(
            'min-w-0 max-w-[160px] shrink truncate px-1 text-xs',
            // Compact, it sits among the composer's muted context.
            compact ? 'text-muted-foreground' : 'font-medium text-foreground/85',
          )}
          title={t('git_island_repository', { name: repository })}
          data-composer-git-repository
        >
          {repository}
        </span>
      )}
      {mergeRequest && (() => {
        const { Icon, tone } = MR_PRESENTATION[mergeRequestKind(mergeRequest)];
        return (
          <button
            type="button"
            onClick={mergeRequest.onOpen}
            className={cn('flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium tabular-nums transition-colors hover:bg-hover', tone)}
            title={t('git_island_merge_request', { iid: mergeRequest.iid, title: mergeRequest.title })}
            data-composer-git-mr={mergeRequestKind(mergeRequest)}
          >
            <Icon aria-hidden className="size-3.5 shrink-0" />
            {mergeRequest.iid}
            {mergeRequest.others > 0 && (
              <span className="font-normal text-muted-foreground" title={t('git_island_merge_request_more', { count: mergeRequest.others })}>
                +{mergeRequest.others}
              </span>
            )}
          </button>
        );
      })()}

      {statusUnavailable && (
        <button
          type="button"
          onClick={() => void statusQuery.refetch()}
          disabled={statusQuery.isFetching}
          className="flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs text-warning transition-colors hover:bg-hover disabled:cursor-default"
          title={t('git_island_status_unavailable_hint')}
          data-composer-git-status-error
        >
          {statusQuery.isFetching
            ? <LoaderIcon aria-hidden className="size-3 animate-spin" />
            : <TriangleAlertIcon aria-hidden className="size-3" />}
          {t('git_island_status_unavailable')}
          <span className="font-medium text-foreground">{t('git_island_status_retry')}</span>
        </button>
      )}

      {/* The MR's latest pipeline, as a status dot. */}
      {pipeline && mergeRequest?.pipelineStatus && (
        <span
          className="flex h-6 shrink-0 items-center gap-1.5 px-1 text-xs text-muted-foreground"
          title={pipeline === 'other'
            ? t('git_island_ci_status', { status: mergeRequest.pipelineStatus })
            : t(`git_island_ci_${pipeline}`)}
          data-composer-git-ci={pipeline}
        >
          <span aria-hidden className={cn('size-1.5 rounded-full', PIPELINE_DOTS[pipeline])} />
          {t('git_island_ci')}
        </span>
      )}

      {/* Ahead/behind — always visible when non-zero; a stat chip, or plain
          text when compact, where it sits in the composer's quiet footer. */}
      {(ahead > 0 || behind > 0) && (
        <div className={cn(
          'flex h-6 shrink-0 items-center gap-1.5 text-xs tabular-nums',
          compact ? 'px-1' : 'rounded-md bg-muted/50 px-1.5',
        )}>
          {ahead > 0 && <span className="text-success">↑{ahead}</span>}
          {behind > 0 && <span className="text-warning">↓{behind}</span>}
        </div>
      )}

      {/* Line counts; the per-status file counts stay in its label */}
      {changedCount > 0 && (
        <button
          type="button"
          onClick={onReviewGit}
          disabled={!onReviewGit}
          className={cn(
            'flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs tabular-nums transition-colors hover:bg-hover disabled:cursor-default',
            !compact && 'font-mono',
          )}
          aria-label={t('diff_summary', {
            additions: String(additions),
            deletions: String(deletions),
            status: statusParts.map((part) => `${part.status}${part.count}`).join(', '),
          })}
          data-composer-git-diff
        >
          <span className={cn('text-success-foreground', !compact && 'font-semibold')}>+{additions}</span>
          <span className={cn('text-destructive-foreground', !compact && 'font-semibold')}>-{deletions}</span>
        </button>
      )}

      {conflictedCount > 0 && (
        <Badge variant="destructive" className="h-6 shrink-0 px-2 text-xs">
          {t('conflicted')} {conflictedCount}
        </Badge>
      )}

      {/* Review — an icon at the right edge, just after the stat chips */}
      {onReviewGit && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6 shrink-0 rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
          onClick={onReviewGit}
          aria-label={t('open_git_review')}
          title={t('open_git_review')}
          data-composer-git-review
        >
          <FileDiffIcon aria-hidden className="size-3.5" />
        </Button>
      )}

      {/* The branch, at the bar's right edge (T3 Code's), with its picker. */}
      <div className="ml-auto flex min-w-0 shrink items-center" data-composer-git-branch>
        {branchName && (
          <DropdownMenu onOpenChange={handleBranchMenuOpenChange}>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  className={cn(
                    'h-7 min-w-0 max-w-[320px] shrink justify-start gap-1 rounded-md text-xs text-muted-foreground hover:bg-hover hover:text-foreground [&_svg]:size-3',
                    compact ? 'px-1' : 'px-2',
                  )}
                  title={t('branch_label', { branch: branchName })}
                />
              }
            >
              <GitBranch aria-hidden className="size-3 shrink-0" />
              <span className="min-w-0 truncate font-medium" data-composer-git-branch-name>{branchName}</span>
              <ChevronDownIcon className="ml-0.5 h-3 w-3 shrink-0 text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-64 min-w-52 overflow-y-auto">
              {branchesRefreshing && (
                <DropdownMenuItem disabled className="text-xs">
                  <LoaderIcon className="mr-2 h-3.5 w-3.5 animate-spin" />
                  {t('refreshing_branches')}
                </DropdownMenuItem>
              )}
              {branchOptions.map((branch) => (
                <DropdownMenuItem
                  key={branch}
                  onClick={() => void handleCheckout(branch)}
                  className={cn('text-xs', branch === branchName && 'font-medium text-primary')}
                >
                  {branch}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </div>
  );
}
