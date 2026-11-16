/**
 * The MR review surface, split into tabs.
 *
 * Previously the middle column was one long scroll of diff. Reviewing an MR
 * actually starts with "what is this and why", moves to "what should I look at
 * first", and only then to the full diff — with CI as a separate question.
 * Each of those is a tab, so none of them buries the others.
 */

import { useEffect, useMemo, useState, type Ref } from 'react';
import { useMrSpaceQuery } from '../hooks/use-mr-space-query';
import { useMrActionOwner } from '../hooks/use-mr-action-owner';
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  FileDiff,
  ListTree,
  Loader2,
  MessageSquareWarning,
  RefreshCw,
  ScrollText,
  type LucideIcon,
} from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/ui/tabs';
import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import { Card, CardContent } from '@/ui/card';
import { ScrollArea } from '@/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { MarkdownResponse } from '@/features/chat/components/message-bubble/markdown-response';
import { MrBuildPanel } from './MrBuildPanel';
import { mrPipelineQueryIdentity } from '../lib/pipeline-context';
import { MrFeedbackPanel } from './MrFeedbackPanel';
import { MrDiffPanel, type MrReviewNavigationRequest } from './MrDiffPanel';
import { fetchMrChanges, fetchMrPipelineStatus, fetchMrRiskHint } from '../api';
import { rankImportantChanges } from '../lib/important-changes';
import { orderUnresolvedReviewThreads } from '../lib/review-discussions';
import type { MrPerspective } from '../lib/mr-perspective';
import type { MergeRequestSummary } from '../types';
import { useMrReviewDiscussions } from '../hooks/use-mr-review-discussions';
import { useActiveSpace } from '@/providers/space-provider';
import { useSpaceMrReviewView } from '@/features/spaces/use-space-page-view';
import type { MrReviewTab } from '@/features/spaces/space-view-state';

interface MrDetailTabsProps {
  mr: MergeRequestSummary;
  runtimeUrl: string | null;
  perspective: MrPerspective;
  /**
   * The worktree this MR is checked out in, when it is.
   *
   * The Build tab needs it to know whether "fix these failures" can go
   * anywhere: an agent with no worktree has nothing to edit, and a button that
   * quietly does nothing is worse than one that says why.
   */
  checkoutPath?: string | null;
  buildTabRef?: Ref<HTMLButtonElement>;
}

type MrDetailTab = MrReviewTab;

function defaultTabForPerspective(perspective: MrPerspective): MrDetailTab {
  return perspective === 'reviewer' ? 'all' : 'feedback';
}

/**
 * A review section tab: icon, title and a one-line summary, left-aligned in
 * a pill that takes the shared hover and selected looks from TabsTrigger.
 */
const TAB_TRIGGER_CLASS =
  'h-full min-w-0 justify-start gap-2 overflow-hidden px-3 py-1.5 text-left [&_svg]:size-4 [&_svg]:shrink-0';

function ReviewTabLabel({
  icon: Icon,
  title,
  description,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
}) {
  return (
    <>
      <Icon aria-hidden="true" />
      <span className="min-w-0 leading-tight">
        <span className="block truncate text-xs font-medium">{title}</span>
        <span className="mt-0.5 block truncate text-2xs font-normal text-muted-foreground">
          {description}
        </span>
      </span>
    </>
  );
}

export function MrDetailTabs({
  mr,
  runtimeUrl,
  perspective,
  checkoutPath,
  buildTabRef,
}: MrDetailTabsProps) {
  const { activeSpace } = useActiveSpace();
  const reviewKey = `${mr.project_id}!${mr.iid}:${perspective}`;
  const [view, updateView] = useSpaceMrReviewView(activeSpace, reviewKey);
  const tab = view.tab ?? defaultTabForPerspective(perspective);
  const setTab = (tab: MrDetailTab) => updateView(view => ({ ...view, tab }));
  const [reviewNavigationRequest, setReviewNavigationRequest] =
    useState<MrReviewNavigationRequest | null>(null);
  const {
    query: reviewDiscussionsQuery,
    threads,
    inlineThreads,
  } = useMrReviewDiscussions(mr);
  const unresolvedCount = useMemo(
    () => threads.filter((thread) => !thread.resolved).length,
    [threads],
  );
  const unresolvedReviewThreads = useMemo(
    () => orderUnresolvedReviewThreads(inlineThreads),
    [inlineThreads],
  );
  const activeReviewIndex = reviewNavigationRequest
    ? unresolvedReviewThreads.findIndex(
        (thread) => thread.id === reviewNavigationRequest.threadId,
      )
    : -1;

  useEffect(() => {
    setReviewNavigationRequest(null);
  }, [mr.project_id, mr.iid]);

  const navigateReviewThread = (direction: 'previous' | 'next') => {
    if (unresolvedReviewThreads.length === 0) return;
    setTab('all');
    setReviewNavigationRequest((current) => {
      const currentIndex = current
        ? unresolvedReviewThreads.findIndex(
            (thread) => thread.id === current.threadId,
          )
        : -1;
      const nextIndex =
        direction === 'next'
          ? (currentIndex + 1) % unresolvedReviewThreads.length
          : currentIndex <= 0
            ? unresolvedReviewThreads.length - 1
            : currentIndex - 1;
      return {
        threadId: unresolvedReviewThreads[nextIndex]!.id,
        requestId: (current?.requestId ?? 0) + 1,
      };
    });
  };

  const openReviewThread = (threadId: string) => {
    setTab('all');
    setReviewNavigationRequest((current) => ({
      threadId,
      requestId: (current?.requestId ?? 0) + 1,
    }));
  };

  const changesQuery = useMrSpaceQuery({
    resource: ['changes', mr.project_id, mr.iid],
    queryKey: ['mr-hub', 'changes', mr.project_id, mr.iid, runtimeUrl],
    queryFn: () =>
      runtimeUrl
        ? fetchMrChanges(runtimeUrl, mr.project_id, mr.iid)
        : Promise.reject(new Error('Runtime not ready')),
    enabled: !!runtimeUrl && perspective === 'reviewer' && tab === 'important',
    staleTime: 60_000,
  });

  const riskQuery = useMrSpaceQuery({
    resource: ['risk-hint', mr.project_id, mr.iid],
    queryKey: ['mr-hub', 'risk-hint', mr.project_id, mr.iid, runtimeUrl],
    queryFn: () =>
      runtimeUrl
        ? fetchMrRiskHint(runtimeUrl, mr.project_id, mr.iid)
        : Promise.reject(new Error('Runtime not ready')),
    enabled: !!runtimeUrl && perspective === 'reviewer' && tab === 'important',
    staleTime: 60_000,
  });

  const pipelineQuery = useMrSpaceQuery({
    ...mrPipelineQueryIdentity(mr.project_id, mr.iid, runtimeUrl),
    queryFn: () =>
      runtimeUrl
        ? fetchMrPipelineStatus(runtimeUrl, mr.project_id, mr.iid)
        : Promise.reject(new Error('Runtime not ready')),
    enabled: !!runtimeUrl && tab === 'build',
    refetchInterval: tab === 'build' ? 20_000 : false,
    staleTime: 10_000,
  });
  const pipelineActions = useMrActionOwner(['refresh-pipeline', mr.web_url, mr.project_id, mr.iid]);

  const important = useMemo(
    () => rankImportantChanges(changesQuery.data?.changes ?? []),
    [changesQuery.data],
  );

  return (
    <Tabs
      value={tab}
      onValueChange={(value) => setTab(value as MrDetailTab)}
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 border-b border-border/70 px-4">
        <TabsList
          aria-label="Merge request review sections"
          className="grid h-auto w-full min-w-0 flex-1 basis-96 grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-1 rounded-none border-0 bg-transparent px-0 py-2"
        >
          {perspective === 'creator' ? (
            <TabsTrigger
              value="feedback"
              className={TAB_TRIGGER_CLASS}
            >
              <ReviewTabLabel
                icon={MessageSquareWarning}
                title="Feedback"
                description={
                  !reviewDiscussionsQuery.data
                    ? reviewDiscussionsQuery.isFetching ? 'Loading review threads' : 'Feedback unavailable'
                    : unresolvedCount > 0
                      ? `${unresolvedCount} unresolved threads`
                      : 'All threads resolved'
                }
              />
            </TabsTrigger>
          ) : null}
          <TabsTrigger
            value="description"
            className={TAB_TRIGGER_CLASS}
          >
            <ReviewTabLabel
              icon={ScrollText}
              title="Overview"
              description={
                mr.description?.trim()
                  ? 'Context & intent'
                  : 'No description added'
              }
            />
          </TabsTrigger>
          {perspective === 'reviewer' ? (
            <TabsTrigger
              value="important"
              className={TAB_TRIGGER_CLASS}
            >
              <ReviewTabLabel
                icon={ListTree}
                title="Review focus"
                description={
                  changesQuery.data
                    ? `${important.length} prioritized files`
                    : 'Prioritized files'
                }
              />
            </TabsTrigger>
          ) : null}
          <TabsTrigger
            value="all"
            className={TAB_TRIGGER_CLASS}
          >
            <ReviewTabLabel
              icon={FileDiff}
              title="Changes"
              description={
                changesQuery.data
                  ? `${changesQuery.data.changes.length} changed files`
                  : perspective === 'reviewer'
                    ? 'Review the diff'
                    : 'Verify fixes'
              }
            />
          </TabsTrigger>
          <TabsTrigger
            value="build"
            ref={buildTabRef}
            className={TAB_TRIGGER_CLASS}
          >
            <ReviewTabLabel
              icon={Activity}
              title="Build"
              description={
                pipelineQuery.data?.latest?.status
                  ? `Pipeline ${pipelineQuery.data.latest.status}`
                  : 'Pipelines & jobs'
              }
            />
          </TabsTrigger>
        </TabsList>
        <div
          className="flex min-h-10 flex-wrap items-center gap-1"
          aria-label="Unresolved review comments"
        >
          <Badge variant="outline" aria-live="polite">
            {!reviewDiscussionsQuery.data
              ? reviewDiscussionsQuery.isFetching ? 'Loading comments…' : 'Comments unavailable'
              : activeReviewIndex >= 0
                ? `${activeReviewIndex + 1} of ${unresolvedReviewThreads.length} inline · ${unresolvedCount} unresolved`
                : `${unresolvedCount} unresolved`}
          </Badge>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Previous unresolved comment"
                  disabled={
                    !reviewDiscussionsQuery.data ||
                    unresolvedReviewThreads.length === 0
                  }
                  onClick={() => navigateReviewThread('previous')}
                />
              }
            >
              <ChevronUp data-icon="inline-start" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              Previous unresolved comment
            </TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Next unresolved comment"
                  disabled={
                    !reviewDiscussionsQuery.data ||
                    unresolvedReviewThreads.length === 0
                  }
                  onClick={() => navigateReviewThread('next')}
                />
              }
            >
              <ChevronDown data-icon="inline-start" aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              Next unresolved comment
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Author feedback -------------------------------------------------- */}
      <TabsContent value="feedback" className="mt-0 min-h-0 flex-1">
        <MrFeedbackPanel mr={mr} onOpenThread={openReviewThread} />
      </TabsContent>

      {/* Description ------------------------------------------------------ */}
      <TabsContent value="description" className="mt-0 min-h-0 flex-1">
        <ScrollArea className="h-full px-4 py-3">
          {mr.description?.trim() ? (
            <MarkdownResponse className="mr-hub-description-markdown text-sm">
              {mr.description}
            </MarkdownResponse>
          ) : (
            <p className="text-xs italic text-muted-foreground">
              No description on this merge request.
            </p>
          )}
        </ScrollArea>
      </TabsContent>

      {/* Important changes ------------------------------------------------ */}
      <TabsContent value="important" className="mt-0 min-h-0 flex-1">
        <ScrollArea className="h-full px-4 py-3">
          {riskQuery.data?.risky && riskQuery.data.signals.length > 0 ? (
            <Alert className="mb-3">
              <AlertTriangle />
              <AlertTitle>May need human review before merge</AlertTitle>
              <AlertDescription>
                <ul className="list-disc pl-4">
                  {riskQuery.data.signals.map((signal) => (
                    <li key={signal}>{signal}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}

          {changesQuery.isPending && changesQuery.isFetching && !changesQuery.data ? (
            <p className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" /> Ranking the changed
              files…
            </p>
          ) : changesQuery.isError && !changesQuery.data ? (
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertDescription>
                {(changesQuery.error as Error).message}
              </AlertDescription>
            </Alert>
          ) : !changesQuery.data ? (
            <Alert><AlertDescription>Connect this Space to load the changed files.</AlertDescription></Alert>
          ) : important.length === 0 ? (
            <Alert>
              <AlertDescription>No file changes on this MR.</AlertDescription>
            </Alert>
          ) : (
            <>
              <p className="mb-2 text-xs text-muted-foreground">
                Sensitive paths first, then the largest real changes. Lockfiles,
                snapshots and generated output are left out.
              </p>
              <ul className="flex flex-col gap-1">
                {important.map((change) => (
                  <li key={change.path}>
                    <Card className="shadow-none">
                      <CardContent className="p-2">
                        <div className="flex items-center gap-1.5">
                          <span
                            className="truncate font-mono text-xs"
                            title={change.path}
                          >
                            {change.path}
                          </span>
                          <Badge
                            variant="outline"
                            className="ml-auto shrink-0 font-mono text-xs font-normal tabular-nums"
                          >
                            +{change.added} / -{change.removed}
                          </Badge>
                        </div>
                        {change.reasons.length > 0 ||
                        change.isNew ||
                        change.isDeleted ||
                        change.isRenamed ? (
                          <div className="mt-0.5 flex flex-wrap gap-1">
                            {change.isNew ? <Tag>new file</Tag> : null}
                            {change.isDeleted ? <Tag>deleted</Tag> : null}
                            {change.isRenamed ? <Tag>renamed</Tag> : null}
                            {change.reasons.map((reason) => (
                              <Tag key={reason} tone="warn">
                                {reason}
                              </Tag>
                            ))}
                          </div>
                        ) : null}
                      </CardContent>
                    </Card>
                  </li>
                ))}
              </ul>
            </>
          )}
        </ScrollArea>
      </TabsContent>

      {/* All changes ------------------------------------------------------ */}
      <TabsContent
        value="all"
        className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <MrDiffPanel key={reviewKey} mr={mr} reviewKey={reviewKey} navigationRequest={reviewNavigationRequest} />
      </TabsContent>

      {/* Build details ---------------------------------------------------- */}
      <TabsContent value="build" className="mt-0 flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b px-4 py-2">
          <p aria-live="polite" className="text-xs text-muted-foreground">
            {pipelineQuery.isError && pipelineQuery.data ? 'Could not refresh. Showing saved pipeline.'
              : pipelineQuery.isCachedData ? 'Showing saved pipeline' : null}
          </p>
          <Button variant="ghost" size="sm" aria-label={pipelineQuery.isError ? 'Retry pipeline' : 'Refresh pipeline'}
            aria-busy={pipelineQuery.isFetching}
            disabled={!pipelineActions.enabled || pipelineQuery.isFetching}
            onClick={() => { if (pipelineActions.tryCapture()) void pipelineQuery.refetch(); }}>
            {pipelineQuery.isFetching ? <Loader2 data-icon="inline-start" className="animate-spin" /> : <RefreshCw data-icon="inline-start" />}
            {pipelineQuery.isError ? 'Retry' : 'Refresh'}
          </Button>
        </div>
        <div className="min-h-0 flex-1">
        {pipelineQuery.isPending && pipelineQuery.isFetching && !pipelineQuery.data ? (
          <p className="inline-flex items-center gap-1.5 px-4 py-3 text-xs text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" /> Loading pipeline…
          </p>
        ) : pipelineQuery.isError && !pipelineQuery.data ? (
          <div className="px-4 py-3">
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertDescription>
                {(pipelineQuery.error as Error).message}
              </AlertDescription>
            </Alert>
          </div>
        ) : !pipelineQuery.data ? (
          <div className="px-4 py-3"><Alert><AlertDescription>Connect this Space to load the pipeline.</AlertDescription></Alert></div>
        ) : !pipelineQuery.data.latest ? (
          <div className="px-4 py-3">
            <Alert>
              <AlertDescription>
                No pipeline has run for this merge request.
              </AlertDescription>
            </Alert>
          </div>
        ) : (
          <MrBuildPanel
            latest={pipelineQuery.data.latest}
            projectId={mr.project_id}
            mrIid={mr.iid}
            reviewUrl={mr.web_url}
            runtimeUrl={runtimeUrl}
            checkedOut={!pipelineQuery.readOnly && Boolean(checkoutPath)}
          />
        )}
        </div>
      </TabsContent>
    </Tabs>
  );
}

function Tag({ children, tone }: { children: React.ReactNode; tone?: 'warn' }) {
  return (
    <Badge
      variant={tone === 'warn' ? 'outline' : 'secondary'}
      className="h-5 px-1.5 text-xs font-normal"
    >
      {children}
    </Badge>
  );
}
