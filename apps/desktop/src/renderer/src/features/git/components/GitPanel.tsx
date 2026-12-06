import { GitBranch, ArrowDownIcon, ArrowUpIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, Columns2Icon, GitCommitHorizontalIcon, GitPullRequestIcon, LoaderIcon, MinusIcon, PanelRightCloseIcon, PanelRightOpenIcon, PilcrowIcon, PlusIcon, RotateCcwIcon, Rows2Icon, Undo2Icon, WrapTextIcon } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from '@/ui/resizable';
import { Button } from '@/ui/button';
import { Badge } from '@/ui/badge';
import { Skeleton } from '@/ui/skeleton';
import { Textarea } from '@/ui/textarea';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/ui/dialog';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { GitFileTree } from './GitFileTree';
import {
  useGitDiscardMutation,
  useGitShipMutation,
  useGitStageMutation,
  useGitUnstageMutation,
} from '@/features/git/hooks/use-git-mutations';
import { resolveGitQuickAction, type GitQuickAction } from '@/features/git/lib/git-smart-actions';
import { useGitResource } from '@/features/git/hooks/use-git-resource';
import { notificationCopy } from '@/features/notifications/notification-copy';
import { notify } from '@/features/notifications/notification-toast';
import { cn } from '@/lib/utils';
import type { GitFile } from '@shared/git-types';
import type { GitDiffLayout, GitLineDiffType } from './GitDiffView';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { settle } from '@/lib/settle';

type GitPanelProps = {
  workspaceId: string;
  paneId?: string;
  isFocused?: boolean;
  /** Secondary-sidebar mode: selected patches open in the separate workbench. */
  onOpenDiff?: (file: GitFile) => void;
};

type GitChangesSection = 'staged' | 'unstaged' | null;

const DIFF_LAYOUT_STORAGE_KEY = 'cairnly-desktop-diff-layout';

type Translate = (key: string, options?: Record<string, unknown>) => string;

function localizeGitHint(hint: string, t: Translate): string {
  if (hint === notificationCopy.git.actionInProgress) return t('git_hint_action_in_progress');
  if (hint === notificationCopy.git.notRepository) return t('git_hint_not_repository');
  if (hint === notificationCopy.git.checkoutBranchFirst) return t('git_hint_checkout_branch_first');
  if (hint === notificationCopy.git.branchDiverged) return t('git_hint_branch_diverged');
  if (hint === notificationCopy.git.branchBehind) return t('git_hint_branch_behind');
  if (hint === notificationCopy.git.noChanges) return t('git_hint_no_changes');
  return hint;
}

function localizeGitQuickAction(action: GitQuickAction, t: Translate): GitQuickAction {
  if (action.kind === 'run') {
    const labelKey =
      action.action === 'commit_push_mr'
        ? 'git_action_commit_push_mr'
        : action.action === 'commit_push'
          ? 'git_action_commit_push'
          : action.action === 'create_mr'
            ? 'git_action_push_create_mr'
            : 'git_action_push';
    return { ...action, label: t(labelKey) };
  }

  if (action.kind === 'open_mr') {
    return { ...action, label: t('git_action_push_create_mr') };
  }

  const labelKey =
    action.label === notificationCopy.git.working
      ? 'git_action_working'
      : action.label === notificationCopy.git.syncBranch
        ? 'git_action_sync_branch'
        : action.label === notificationCopy.git.pullFirst
          ? 'git_action_pull_first'
          : 'git_action_commit';

  return {
    ...action,
    label: t(labelKey),
    hint: localizeGitHint(action.hint, t),
  };
}

function loadDiffLayout(): GitDiffLayout {
  try {
    const raw = localStorage.getItem(DIFF_LAYOUT_STORAGE_KEY);
    if (raw === 'split' || raw === 'stacked') return raw;
  } catch {
    /* ignore */
  }
  return 'stacked';
}

function saveDiffLayout(layout: GitDiffLayout): void {
  try {
    localStorage.setItem(DIFF_LAYOUT_STORAGE_KEY, layout);
  } catch {
    /* ignore */
  }
}

const LazyGitDiffView = lazy(() =>
  import('./GitDiffView').then((module) => ({
    default: module.GitDiffView,
  })),
);

function DiffSkeleton() {
  return (
    <div className="space-y-2 p-4">
      <Skeleton className="h-4 w-48" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-5/6" />
    </div>
  );
}

export function GitPanel({ workspaceId, paneId, isFocused = true, onOpenDiff }: GitPanelProps) {
  const { t } = useTranslation('chat');
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const canRefresh = isFocused && Boolean(runtimeUrl);
  const [selectedFile, setSelectedFile] = useState<GitFile | null>(null);
  const [commitMessage, setCommitMessage] = useState('');
  const [commitDialogOpen, setCommitDialogOpen] = useState(false);
  const [openChangesSection, setOpenChangesSection] = useState<GitChangesSection>('unstaged');
  const [isChangesCollapsed, setIsChangesCollapsed] = useState(false);
  const [diffLayout, setDiffLayout] = useState<GitDiffLayout>(loadDiffLayout);
  const [diffFullContext, setDiffFullContext] = useState(false);
  const [diffWrap, setDiffWrap] = useState(true);
  const [diffLineDiffType, setDiffLineDiffType] = useState<GitLineDiffType>('word');

  const statusQuery = useGitResource(workspaceId, 'status', canRefresh, true);
  const gitStatus = statusQuery.data ?? null;
  const gitStatusRefreshing = statusQuery.isFetching;
  const gitStatusError = statusQuery.error?.message ?? null;
  const branchInfo = useMemo(() => {
    if (!gitStatus) return null;
    return {
      branch: gitStatus.branch,
      ahead: gitStatus.ahead ?? 0,
      behind: gitStatus.behind ?? 0,
      upstream: gitStatus.upstream ?? null,
    };
  }, [gitStatus]);
  const gitlabQuery = useGitResource(workspaceId, 'gitlabStatus', canRefresh && Boolean(gitStatus?.is_repo));
  const gitlabStatus = gitlabQuery.data ?? null;

  const stageMutation = useGitStageMutation(workspaceId);
  const unstageMutation = useGitUnstageMutation(workspaceId);
  const discardMutation = useGitDiscardMutation(workspaceId);
  const shipMutation = useGitShipMutation(workspaceId);

  const { confirm, confirmDialog } = useConfirmDialog();

  const refetchStatus = statusQuery.refetch;
  const refetchGitlab = gitlabQuery.refetch;
  const isRepository = gitStatus?.is_repo;
  const handleRefresh = useCallback(() => {
    if (!runtimeUrl) return;
    void refetchStatus();
    if (isRepository) void refetchGitlab();
  }, [runtimeUrl, refetchStatus, refetchGitlab, isRepository]);

  useEffect(() => {
    saveDiffLayout(diffLayout);
  }, [diffLayout]);

  // Full context is a per-file fetch mode; reset it when switching files.
  useEffect(() => {
    setDiffFullContext(false);
  }, [selectedFile?.path]);

  const files = gitStatus?.files ?? [];
  const branch = branchInfo?.branch ?? gitStatus?.branch ?? '';
  const stagedOpen = openChangesSection === 'staged';
  const unstagedOpen = openChangesSection === 'unstaged';
  const diffStats = gitStatus?.diffStats;
  const hasDiffStats = Boolean(diffStats && (diffStats.additions > 0 || diffStats.deletions > 0));
  const stagedFiles = useMemo(() => files.filter((f) => f.staged), [files]);
  const unstagedFiles = useMemo(() => files.filter((f) => f.unstaged), [files]);
  const quickAction = useMemo(
    () =>
      localizeGitQuickAction(
        resolveGitQuickAction(gitStatus ?? null, shipMutation.isPending, Boolean(gitlabStatus?.authenticated)),
        t,
      ),
    [gitStatus, gitlabStatus?.authenticated, shipMutation.isPending, t],
  );

  const runQuickAction = useCallback(
    async (message = commitMessage) => {
      if (quickAction.kind !== 'run') {
        if (quickAction.kind === 'hint') notify.info(quickAction.hint);
        return;
      }
      const settled = await settle(async () => {
        const title =
          message.trim() ||
          t('update_workspace', {
            branch: branch || t('workspace_placeholder'),
          });
        const result = await shipMutation.mutateAsync({
          action: quickAction.action,
          commitMessage: title,
          all: true,
          mergeRequest: { title, draft: true },
        });
        const finalStep = [...result.steps].reverse().find((s) => s.status === 'success' && s.detail);
        notify.success(finalStep?.detail || notificationCopy.git.actionCompleted(quickAction.label));
        setCommitMessage('');
        setCommitDialogOpen(false);
      });
      if (!settled.ok) {
        const error = settled.error;
        notify.danger(error instanceof Error ? error.message : String(error));
      }
    },
    [branch, commitMessage, quickAction, shipMutation, t],
  );

  const stageFiles = useCallback(
    (targetFiles: GitFile[]) => {
      const paths = Array.from(new Set(targetFiles.filter((file) => file.unstaged).map((file) => file.path)));
      if (paths.length === 0) return;
      stageMutation.mutate(paths, {
        onError: (error) => notify.danger(error instanceof Error ? error.message : String(error)),
      });
    },
    [stageMutation],
  );

  const stageFile = useCallback(
    (file: GitFile) => {
      stageFiles([file]);
    },
    [stageFiles],
  );

  const unstageFiles = useCallback(
    (targetFiles: GitFile[]) => {
      const paths = Array.from(new Set(targetFiles.filter((file) => file.staged).map((file) => file.path)));
      if (paths.length === 0) return;
      unstageMutation.mutate(paths, {
        onError: (error) => notify.danger(error instanceof Error ? error.message : String(error)),
      });
    },
    [unstageMutation],
  );

  const unstageFile = useCallback(
    (file: GitFile) => {
      unstageFiles([file]);
    },
    [unstageFiles],
  );

  const stageAll = useCallback(() => {
    const paths = unstagedFiles.map((f) => f.path);
    if (paths.length === 0) return;
    stageMutation.mutate(paths, {
      onError: (error) => notify.danger(error instanceof Error ? error.message : String(error)),
    });
  }, [stageMutation, unstagedFiles]);

  const unstageAll = useCallback(() => {
    const paths = stagedFiles.map((f) => f.path);
    if (paths.length === 0) return;
    unstageMutation.mutate(paths, {
      onError: (error) => notify.danger(error instanceof Error ? error.message : String(error)),
    });
  }, [unstageMutation, stagedFiles]);

  const discardFile = useCallback(
    async (file: GitFile) => {
      const confirmed = await confirm({
        title: t('discard_changes'),
        description: t('discard_file_desc', { path: file.path }),
        confirmLabel: t('discard'),
        variant: 'destructive',
      });
      if (!confirmed) return;
      discardMutation.mutate([{ path: file.path, status: file.status }], {
        onError: (error) => notify.danger(error instanceof Error ? error.message : String(error)),
      });
    },
    [confirm, discardMutation, t],
  );

  const discardFiles = useCallback(
    async (targetFiles: GitFile[]) => {
      const filesToDiscard = Array.from(new Map(targetFiles.map((file) => [file.path, file])).values());
      if (filesToDiscard.length === 0) return;
      const confirmed = await confirm({
        title: t('discard_folder_changes'),
        description: t('discard_folder_desc', {
          count: filesToDiscard.length,
          suffix: filesToDiscard.length === 1 ? '' : 's',
        }),
        confirmLabel: t('discard'),
        variant: 'destructive',
      });
      if (!confirmed) return;
      discardMutation.mutate(
        filesToDiscard.map((file) => ({
          path: file.path,
          status: file.status,
        })),
        {
          onError: (error) => notify.danger(error instanceof Error ? error.message : String(error)),
        },
      );
    },
    [confirm, discardMutation, t],
  );

  const discardAll = useCallback(async () => {
    if (unstagedFiles.length === 0) return;
    const confirmed = await confirm({
      title: t('discard_all_changes'),
      description: t('discard_all_desc', { count: unstagedFiles.length }),
      confirmLabel: t('discard_all'),
      variant: 'destructive',
    });
    if (!confirmed) return;
    discardMutation.mutate(
      unstagedFiles.map((f) => ({ path: f.path, status: f.status })),
      {
        onError: (error) => notify.danger(error instanceof Error ? error.message : String(error)),
      },
    );
  }, [confirm, discardMutation, t, unstagedFiles]);

  if (!gitStatus && !gitStatusRefreshing && gitStatusError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-background p-6 text-center">
        <p className="text-sm text-destructive">{gitStatusError}</p>
        <Button size="sm" variant="outline" onClick={handleRefresh}>
          <RotateCcwIcon className="mr-1.5 h-3.5 w-3.5" /> {t('retry')}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-background">
      {confirmDialog}
      <Dialog open={commitDialogOpen} onOpenChange={setCommitDialogOpen}>
        <DialogContent className="max-w-md">
          <form
            className="contents"
            onSubmit={(event) => {
              event.preventDefault();
              void runQuickAction(commitMessage);
            }}
          >
            <DialogHeader>
              <DialogTitle className="text-sm font-medium">{quickAction.label}</DialogTitle>
              <DialogDescription>{t('enter_git_action_message')}</DialogDescription>
            </DialogHeader>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground" htmlFor="git-commit-message">
                {t('message')}
              </label>
              <Textarea
                id="git-commit-message"
                value={commitMessage}
                onChange={(event) => setCommitMessage(event.target.value)}
                placeholder={t('update_workspace', {
                  branch: branch || t('workspace_placeholder'),
                })}
                rows={4}
                autoFocus
                className="min-h-24 resize-y border-border/70 px-2.5 py-2 text-xs leading-5 shadow-none"
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    void runQuickAction(commitMessage);
                  }
                }}
              />
            </div>
            <DialogFooter className="gap-2 sm:gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setCommitDialogOpen(false)}>
                {t('cancel_edit')}
              </Button>
              <Button
                type="submit"
                size="sm"
                className="gap-1.5"
                disabled={quickAction.disabled || shipMutation.isPending}
              >
                {shipMutation.isPending ? (
                  <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
                ) : quickAction.kind === 'run' && quickAction.action.includes('mr') ? (
                  <GitPullRequestIcon className="h-3.5 w-3.5" />
                ) : (
                  <GitCommitHorizontalIcon className="h-3.5 w-3.5" />
                )}
                {quickAction.label}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Header: branch switcher + sync stats + diff controls */}
      <div data-git-panel-header className={cn(onOpenDiff && "h-auto! flex-wrap gap-y-1 py-1", "flex h-10 shrink-0 items-center gap-1.5 border-b border-border/40 px-2")}
      >
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          onClick={handleRefresh}
          title={t('refresh_git_status')}
        >
          <RotateCcwIcon className={`h-3.5 w-3.5 ${gitStatusRefreshing ? 'animate-spin' : ''}`} />
        </Button>

        <div
          data-git-current-branch
          className="flex h-6 min-w-0 max-w-40 items-center gap-1.5 px-1.5 text-xs text-foreground"
          title={t('current_branch_title', {
            branch: branch || t('no_branch'),
          })}
        >
          <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate font-medium">{branch || t('no_branch')}</span>
        </div>

        {branchInfo && (branchInfo.ahead > 0 || branchInfo.behind > 0) && (
          <div className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            {branchInfo.ahead > 0 && (
              <span className="flex items-center gap-0.5 text-success">
                <ArrowUpIcon className="h-3 w-3" />
                {branchInfo.ahead}
              </span>
            )}
            {branchInfo.behind > 0 && (
              <span className="flex items-center gap-0.5 text-warning">
                <ArrowDownIcon className="h-3 w-3" />
                {branchInfo.behind}
              </span>
            )}
          </div>
        )}

        {hasDiffStats && diffStats && (
          <span
            className="flex shrink-0 items-center gap-1 text-xs tabular-nums"
            title={t('additions_deletions', {
              additions: diffStats.additions,
              deletions: diffStats.deletions,
            })}
          >
            <span className="text-success-foreground">+{diffStats.additions}</span>
            <span className="text-destructive-foreground">-{diffStats.deletions}</span>
          </span>
        )}

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            className="h-7 shrink-0 gap-1.5 border-border bg-background px-2 text-xs font-medium text-foreground shadow-none hover:bg-hover hover:text-foreground"
            onClick={() => {
              if (quickAction.kind === 'hint') {
                notify.info(quickAction.hint);
                return;
              }
              setCommitDialogOpen(true);
            }}
            disabled={quickAction.disabled || shipMutation.isPending}
            title={quickAction.kind === 'hint' ? quickAction.hint : quickAction.label}
          >
            {shipMutation.isPending ? (
              <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
            ) : quickAction.kind === 'run' && quickAction.action.includes('mr') ? (
              <GitPullRequestIcon className="h-3.5 w-3.5 text-muted-foreground" />
            ) : (
              <GitCommitHorizontalIcon className="h-3.5 w-3.5 text-muted-foreground" />
            )}
            {quickAction.label}
          </Button>

          {!onOpenDiff && <>
          <div
            className={cn('flex shrink-0 items-center gap-1', !selectedFile && 'pointer-events-none opacity-40')}
            aria-disabled={!selectedFile}
          >
            <Button
              variant="ghost"
              size="sm"
              className={cn('h-7 px-2 text-xs font-medium', diffFullContext && 'state-selected text-foreground')}
              onClick={() => setDiffFullContext((value) => !value)}
              title={t('show_full_file_context')}
              disabled={!selectedFile}
            >
              {diffFullContext ? t('full_file') : t('show_full_file')}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className={cn('h-7 w-7', diffWrap && 'state-selected text-foreground')}
              onClick={() => setDiffWrap((value) => !value)}
              title={t('toggle_word_wrap')}
              disabled={!selectedFile}
            >
              <WrapTextIcon className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className={cn('h-7 w-7', diffLineDiffType !== 'none' && 'state-selected text-foreground')}
              onClick={() => setDiffLineDiffType((value) => (value === 'none' ? 'word' : 'none'))}
              title={t('toggle_word_diff')}
              disabled={!selectedFile}
            >
              <PilcrowIcon className="h-3.5 w-3.5" />
            </Button>
            <div className="h-4 w-px bg-border/70" aria-hidden />
            <Button
              variant="ghost"
              size="icon"
              className={cn('h-7 w-7', diffLayout === 'split' && 'state-selected text-foreground')}
              onClick={() => setDiffLayout('split')}
              title={t('side_by_side')}
              disabled={!selectedFile}
            >
              <Columns2Icon className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className={cn('h-7 w-7', diffLayout === 'stacked' && 'state-selected text-foreground')}
              onClick={() => setDiffLayout('stacked')}
              title={t('unified')}
              disabled={!selectedFile}
            >
              <Rows2Icon className="h-3.5 w-3.5" />
            </Button>
          </div>
          <div className="h-4 w-px bg-border/70" aria-hidden />
          <Button
            data-git-tree-toggle
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            onClick={() => setIsChangesCollapsed((collapsed) => !collapsed)}
            title={isChangesCollapsed ? t('show_changed_files') : t('hide_changed_files')}
            aria-label={isChangesCollapsed ? t('show_changed_files') : t('hide_changed_files')}
            aria-pressed={!isChangesCollapsed}
          >
            {isChangesCollapsed ? (
              <PanelRightOpenIcon size="1em" data-icon="icon-only" aria-hidden />
            ) : (
              <PanelRightCloseIcon size="1em" data-icon="icon-only" aria-hidden />
            )}
          </Button>
          </>}
        </div>
      </div>

      {/* Main content: diff editor (left) | changed-file tree (right) */}
      <ResizablePanelGroup direction="horizontal" className="min-h-0 flex-1 bg-background">
        {!onOpenDiff && <ResizablePanel defaultSize={isChangesCollapsed ? 100 : 66} minSize={isChangesCollapsed ? 80 : 60}>
          <div data-git-diff-editor className="h-full min-h-0 min-w-0 overflow-auto bg-background">
            {selectedFile ? (
              <Suspense fallback={<DiffSkeleton />}>
                <LazyGitDiffView
                  workspaceId={workspaceId}
                  paneId={paneId}
                  selectedFile={selectedFile}
                  comparisonRef="HEAD"
                  options={{
                    layout: diffLayout,
                    fullContext: diffFullContext,
                    wrap: diffWrap,
                    lineDiffType: diffLineDiffType,
                  }}
                />
              </Suspense>
            ) : (
              <div className="flex h-full flex-col items-center justify-center select-none p-8 text-center">
                <GitBranch className="mb-3 h-8 w-8 text-muted-foreground/30" />
                <p className="text-sm text-muted-foreground">{t('select_file_view_diff')}</p>
              </div>
            )}
          </div>
        </ResizablePanel>}

        {!onOpenDiff && !isChangesCollapsed && <ResizableHandle className="bg-transparent" />}

        {(onOpenDiff || !isChangesCollapsed) && (
          <ResizablePanel defaultSize={onOpenDiff ? 100 : 34}>
            <div
              data-git-file-tree-sidebar
              className={cn("relative z-10 flex h-full flex-col bg-background", !onOpenDiff && "border-l border-border/60")}
            >
              {/* File trees — fill remaining height. Each open section flexes
                  proportionally to its file count so a long unstaged list does
                  not crush a short staged list (and vice versa). Collapsed
                  sections shrink to just their header row. */}
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
                {!gitStatus && gitStatusRefreshing ? (
                  <div className="space-y-2 p-3">
                    <Skeleton className="h-4 w-32" />
                    <Skeleton className="h-4 w-40" />
                    <Skeleton className="h-4 w-28" />
                  </div>
                ) : files.length === 0 ? (
                  <div className="flex h-full flex-col items-center justify-center p-6 text-center">
                    <CheckIcon className="mb-2 h-6 w-6 text-muted-foreground/30" />
                    <p className="text-xs text-muted-foreground">{t('no_changes')}</p>
                  </div>
                ) : (
                  <>
                    {/* Staged Changes */}
                    <Collapsible
                      open={stagedOpen}
                      onOpenChange={(open) => setOpenChangesSection(open ? 'staged' : null)}
                      className={cn('flex min-h-0 flex-col', stagedOpen && stagedFiles.length > 0 ? '' : 'shrink-0')}
                      style={
                        stagedOpen && stagedFiles.length > 0
                          ? {
                              flexGrow: Math.max(1, stagedFiles.length),
                              flexBasis: 0,
                            }
                          : undefined
                      }
                    >
                      <div className="flex shrink-0 items-center border-b border-border/60 px-2 py-1">
                        <CollapsibleTrigger className="flex flex-1 items-center gap-1 text-xs font-medium hover:text-foreground">
                          {stagedOpen ? (
                            <ChevronDownIcon className="size-3" aria-hidden />
                          ) : (
                            <ChevronRightIcon className="size-3" aria-hidden />
                          )}
                          {t('staged_changes')}
                          {stagedFiles.length > 0 && (
                            <Badge variant="secondary" className="ml-1 h-4 px-1 text-xs">
                              {stagedFiles.length}
                            </Badge>
                          )}
                        </CollapsibleTrigger>
                        {stagedFiles.length > 0 && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-5 w-5"
                            onClick={unstageAll}
                            title={t('unstage_all')}
                          >
                            <MinusIcon className="h-3 w-3" />
                          </Button>
                        )}
                      </div>
                      <CollapsibleContent
                        className={cn(
                          'min-h-0 overflow-hidden data-open:flex data-open:flex-col',
                          stagedFiles.length > 0 && 'flex-1',
                        )}
                      >
                        {stagedFiles.length > 0 ? (
                          <div className="min-h-0 flex-1 overflow-auto">
                            <GitFileTree
                              files={stagedFiles}
                              selectedFile={selectedFile}
                              onSelect={(file) => { setSelectedFile(file); onOpenDiff?.(file); }}
                              onUnstage={unstageFile}
                              onUnstageMany={unstageFiles}
                              onDiscard={discardFile}
                              onDiscardMany={discardFiles}
                            />
                          </div>
                        ) : (
                          <p className="px-4 py-1.5 text-xs text-muted-foreground">{t('no_staged_changes')}</p>
                        )}
                      </CollapsibleContent>
                    </Collapsible>

                    {/* Unstaged Changes */}
                    <Collapsible
                      open={unstagedOpen}
                      onOpenChange={(open) => setOpenChangesSection(open ? 'unstaged' : null)}
                      className={cn(
                        'flex min-h-0 flex-col border-t border-border/60',
                        unstagedOpen && unstagedFiles.length > 0 ? '' : 'shrink-0',
                      )}
                      style={
                        unstagedOpen && unstagedFiles.length > 0
                          ? {
                              flexGrow: Math.max(1, unstagedFiles.length),
                              flexBasis: 0,
                            }
                          : undefined
                      }
                    >
                      <div className="flex shrink-0 items-center border-b border-border/60 px-2 py-1">
                        <CollapsibleTrigger className="flex flex-1 items-center gap-1 text-xs font-medium hover:text-foreground">
                          {unstagedOpen ? (
                            <ChevronDownIcon className="size-3" aria-hidden />
                          ) : (
                            <ChevronRightIcon className="size-3" aria-hidden />
                          )}
                          {t('changes')}
                          {unstagedFiles.length > 0 && (
                            <Badge variant="secondary" className="ml-1 h-4 px-1 text-xs">
                              {unstagedFiles.length}
                            </Badge>
                          )}
                        </CollapsibleTrigger>
                        <div className="flex items-center gap-0.5">
                          {unstagedFiles.length > 0 && (
                            <>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-5 w-5"
                                onClick={() => void discardAll()}
                                title={t('discard_all_changes_action')}
                              >
                                <Undo2Icon className="h-3 w-3" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-5 w-5"
                                onClick={stageAll}
                                title={t('stage_all')}
                              >
                                <PlusIcon className="h-3 w-3" />
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                      <CollapsibleContent
                        className={cn(
                          'min-h-0 overflow-hidden data-open:flex data-open:flex-col',
                          unstagedFiles.length > 0 && 'flex-1',
                        )}
                      >
                        {unstagedFiles.length > 0 ? (
                          <div className="min-h-0 flex-1 overflow-auto">
                            <GitFileTree
                              files={unstagedFiles}
                              selectedFile={selectedFile}
                              onSelect={(file) => { setSelectedFile(file); onOpenDiff?.(file); }}
                              onStage={stageFile}
                              onStageMany={stageFiles}
                              onDiscard={discardFile}
                              onDiscardMany={discardFiles}
                            />
                          </div>
                        ) : (
                          <p className="px-4 py-1.5 text-xs text-muted-foreground">{t('no_unstaged_changes')}</p>
                        )}
                      </CollapsibleContent>
                    </Collapsible>
                  </>
                )}
              </div>
            </div>
          </ResizablePanel>
        )}
      </ResizablePanelGroup>
    </div>
  );
}
