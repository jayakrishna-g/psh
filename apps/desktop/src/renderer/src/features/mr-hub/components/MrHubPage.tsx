import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { GitMerge, Loader2 } from 'lucide-react';
import { useActiveSpace, useActiveSpaceRuntimeUrl } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { useSpaceIntegrationRevision } from '@/lib/use-space-integration-revision';
import { useSpaceMrHubView, useSpaceMrReviewView } from '@/features/spaces/use-space-page-view';
import { MrReadAccess, useMrSpaceQuery } from '../hooks/use-mr-space-query';
import { Alert, AlertDescription } from '@/ui/alert';
import { Button } from '@/ui/button';
import { ToggleGroup, ToggleGroupItem } from '@/ui/toggle-group';
import { cn } from '@/lib/utils';
import { fetchGitlabStatus, fetchMrDetail } from '../api';
import {
  perspectiveForMr,
  type MrListScope,
  type MrPerspective,
} from '../lib/mr-perspective';
import type { MergeRequestSummary } from '../types';
import { MrListPanel } from './MrListPanel';
import { MrReviewCommentsPanel } from './MrReviewCommentsPanel';
import { MrDetailTabs } from './MrDetailTabs';
import { MrActionsBar } from './MrActionsBar';
import { MrCheckoutBar } from './MrCheckoutBar';
import { MrAgentLauncher } from './MrAgentLauncher';
import { MrReviewHeader } from './MrReviewHeader';
import { ConnectGitlabCard } from './ConnectGitlabCard';
import { PageHeader } from '@/ui/page-header';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/ui/card';

export interface MrHubSearch {
  project?: number;
  iid?: number;
}

export function MrHubPage() {
  const { activeSpace } = useActiveSpace();
  const accountId = useUser()?.id;
  const gitlabRevision = useSpaceIntegrationRevision('gitlab');
  // Discovery and mounted selection belong to one environment/GitLab identity.
  // Authored drafts live separately, keyed by their actual review source.
  return accountId ? <MrHubSpacePage key={`${accountId}:${activeSpace.id}:${gitlabRevision}`} /> : null;
}

function MrHubSpacePage() {
  const runtimeUrl = useActiveSpaceRuntimeUrl();
  const navigate = useNavigate({ from: '/mr-hub/' });
  const search = useSearch({ from: '/_app/mr-hub/' }) as MrHubSearch;
  const { activeSpace } = useActiveSpace();
  const [{ scope, perspective, pane }, updateView] = useSpaceMrHubView(activeSpace);
  const setPane = useCallback((pane: 'list' | 'review' | 'actions') => updateView(view => ({ ...view, pane })), [updateView]);
  const setScope = useCallback((scope: MrListScope) => updateView(view => ({ ...view, scope })), [updateView]);
  const setPerspective = useCallback((perspective: MrPerspective) => updateView(view => ({ ...view, perspective })), [updateView]);
  const shellRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<'compact' | 'split' | 'wide'>('compact');
  const measuredLayout = useRef(layout);
  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    // The app sidebar changes content width independently of the window.
    // Only crossing a breakpoint rerenders; panes stay mounted while hidden.
    const measure = (width: number) => {
      const next = width >= 1360 ? 'wide' : width >= 960 ? 'split' : 'compact';
      if (next === measuredLayout.current) return;
      measuredLayout.current = next;
      // A resize must not hide the editor/control the user is working in.
      const focused = document.activeElement?.closest<HTMLElement>('[data-mr-pane]');
      const focusedPane = focused?.dataset.mrPane;
      if (focused && shell.contains(focused) && (focusedPane === 'list' || focusedPane === 'review' || focusedPane === 'actions')) {
        setPane(focusedPane);
      }
      setLayout(next);
    };
    measure(shell.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => measure(entry.contentRect.width));
    observer.observe(shell);
    return () => observer.disconnect();
  }, [setPane]);

  const statusQuery = useMrSpaceQuery({
    resource: ['gitlab-status'],
    queryKey: ['mr-hub', 'gitlab-status', runtimeUrl],
    queryFn: () =>
      runtimeUrl
        ? fetchGitlabStatus(runtimeUrl)
        : Promise.reject(new Error('Runtime not ready')),
    enabled: !!runtimeUrl,
    staleTime: 60_000,
  });

  const selectedKey =
    search.project && search.iid ? `${search.project}!${search.iid}` : null;

  // Lightweight summary from the list (snappy selection / list highlight).
  const [selectedSummary, setSelectedSummary] =
    useState<MergeRequestSummary | null>(null);

  // Only keep a summary selected in this mounted account/Space. Deep links use
  // the scoped detail cache, never a URL-only scan of other accounts' lists.
  useEffect(() => {
    setSelectedSummary(prev => prev?.project_id === search.project && prev?.iid === search.iid ? prev : null);
  }, [search.project, search.iid]);

  // Always fetch the MR detail for the selected MR. The list endpoint omits
  // the parent project's clone URL; only the detail merges in
  // `http_url_to_repo` / `default_branch`, which "Checkout locally" needs.
  const detailQuery = useMrSpaceQuery({
    resource: ['detail', search.project, search.iid],
    queryKey: ['mr-hub', 'detail', search.project, search.iid, runtimeUrl],
    queryFn: () =>
      runtimeUrl && search.project && search.iid
        ? fetchMrDetail(runtimeUrl, search.project, search.iid)
        : Promise.reject(new Error('Runtime not ready')),
    enabled: !!runtimeUrl && !statusQuery.readOnly && !!search.project && !!search.iid,
    staleTime: 30_000,
  });

  // Merge detail over the summary so downstream panels (checkout/actions/diff)
  // always see the enriched fields once detail resolves. Memoized so the
  // reference is stable across renders (avoids re-running child effects).
  const selectedMr: MergeRequestSummary | null = useMemo(
    () =>
      detailQuery.data && search.project && search.iid
        ? { ...(selectedSummary ?? {}), ...detailQuery.data }
        : selectedSummary,
    [detailQuery.data, selectedSummary, search.project, search.iid],
  );

  const canRead = !statusQuery.readOnly && !!statusQuery.data?.connected;
  const canReview = canRead && !detailQuery.readOnly;
  const [, updateReviewView] = useSpaceMrReviewView(activeSpace, `${selectedKey ?? ''}:${perspective}`);
  const buildTabRef = useRef<HTMLButtonElement>(null);
  const focusBuildOnRender = useRef(false);
  useLayoutEffect(() => {
    if (!focusBuildOnRender.current) return;
    focusBuildOnRender.current = false;
    buildTabRef.current?.focus();
  });
  const openBuild = () => {
    if (!selectedMr) return;
    focusBuildOnRender.current = true;
    updateReviewView(view => ({ ...view, tab: 'build' }));
    setPane('review');
  };
  // A verified checkout is action authority, not retained review data. Revoke
  // it during render so a new launcher never mounts with the old destination,
  // even for the frame before the checkout card's discovery effect runs.
  const checkoutOwner = useMemo(() => ({}), [
    activeSpace.id, activeSpace.generation, runtimeUrl, selectedKey,
    selectedMr?.http_url_to_repo, selectedMr?.source_branch, canReview,
  ]);
  const currentCheckoutOwner = useRef(checkoutOwner);
  useLayoutEffect(() => {
    currentCheckoutOwner.current = checkoutOwner;
  });
  const [checkout, setCheckout] = useState<{
    owner: object;
    path: string | null;
    host: { id: string; label: string } | null;
  } | null>(null);
  const checkoutPath = canReview && checkout?.owner === checkoutOwner ? checkout.path : null;
  const checkoutHost = canReview && checkout?.owner === checkoutOwner ? checkout.host : null;
  const handleCheckoutPathChange = useCallback(
    (path: string | null, host?: { id: string; label: string } | null) => {
      if (currentCheckoutOwner.current === checkoutOwner) setCheckout({ owner: checkoutOwner, path, host: host ?? null });
    },
    [checkoutOwner],
  );

  const handleSelect = useCallback(
    (mr: MergeRequestSummary) => {
      setSelectedSummary(mr);
      setPane('review');
      setPerspective(perspectiveForMr(scope, mr, statusQuery.data?.username));
      navigate({
        search: { project: mr.project_id, iid: mr.iid } as MrHubSearch,
        replace: true,
      });
    },
    [navigate, scope, statusQuery.data?.username, setPerspective, setPane],
  );

  const handleScopeChange = useCallback(
    (nextScope: MrListScope) => {
      setScope(nextScope);
      setPerspective(
        perspectiveForMr(nextScope, selectedMr, statusQuery.data?.username),
      );
    },
    [selectedMr, statusQuery.data?.username, setScope, setPerspective],
  );

  // Every full-page route (Settings, Marketplace, MCP, …) mounts PageHeader at
  // the top: it renders the drag region + sidebar-reopen control that macOS
  // needs to be able to drag the window from the top of the content area, and
  // — for Win/Linux custom-titlebar builds — injects the page title into the
  // OS titlebar slot. MR Hub was missing this, so the whole top of its view
  // was un-draggable on macOS.
  const shell = (children: ReactNode) => (
    <div ref={shellRef} className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <PageHeader title="MR Hub" />
      {children}
    </div>
  );

  if (statusQuery.isPending && statusQuery.isFetching && !statusQuery.data) {
    return shell(
      <div className="flex flex-1 items-center justify-center p-6">
        <Card className="w-full max-w-sm">
          <CardContent className="flex items-center justify-center gap-2 p-4 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" /> Checking GitLab
            connection…
          </CardContent>
        </Card>
      </div>,
    );
  }
  if (!statusQuery.readOnly && !statusQuery.data?.connected && runtimeUrl) {
    return shell(
      <ConnectGitlabCard />,
    );
  }

  const visiblePane = !selectedMr ? (layout === 'compact' ? 'list' : 'review')
    : layout !== 'compact' && pane === 'list' ? 'review' : pane;
  const cacheMessage = !activeSpace.connected
    ? `Reconnect ${activeSpace.name} to refresh merge requests and take actions.`
    : statusQuery.isError
      ? statusQuery.data
        ? `Could not refresh ${activeSpace.name}. Saved merge requests remain available.`
        : `Could not load GitLab for ${activeSpace.name}. Retry to load merge requests.`
      : statusQuery.isCachedData ? `Refreshing ${activeSpace.name}… Saved results are read-only until verified.` : null;

  return shell(<>
    {cacheMessage && <div className="shrink-0 px-4 py-2"><Alert role="status"><AlertDescription className="flex items-center justify-between gap-3">
      <span>{cacheMessage}</span>
      {activeSpace.connected && statusQuery.isError && <Button variant="outline" size="sm" disabled={statusQuery.isFetching} onClick={() => void statusQuery.refetch()}>Retry</Button>}
    </AlertDescription></Alert></div>}
    {layout !== 'wide' && (
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b px-4 py-2">
        <ToggleGroup type="single" size="sm" value={visiblePane} aria-label="MR Hub view"
          onValueChange={value => { if (value) setPane(value as 'list' | 'review' | 'actions'); }}>
          {layout === 'compact' && <ToggleGroupItem value="list">List</ToggleGroupItem>}
          <ToggleGroupItem value="review" disabled={!selectedMr}>Review</ToggleGroupItem>
          <ToggleGroupItem value="actions" disabled={!selectedMr}>Actions</ToggleGroupItem>
        </ToggleGroup>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {selectedMr ? `${selectedMr.references?.full ?? `!${selectedMr.iid}`} · ${selectedMr.title}` : 'Choose a merge request to get started'}
        </span>
      </div>
    )}
    <div
      className="grid min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
      style={{
        gridTemplateColumns: layout === 'wide' ? '280px minmax(0, 1fr) 320px'
          : layout === 'split' ? '280px minmax(0, 1fr)' : 'minmax(0, 1fr)',
        gridTemplateRows: 'minmax(0, 1fr)',
      }}
    >
      <section data-mr-pane="list" aria-label="Merge request list" className={cn('flex min-h-0 min-w-0 flex-col overflow-hidden',
        layout !== 'compact' && 'border-r', layout === 'compact' && visiblePane !== 'list' && 'hidden')}>
      <MrListPanel
        canRead={canRead}
        scope={scope}
        onScopeChange={handleScopeChange}
        selectedKey={selectedKey}
        onSelect={handleSelect}
      />
      </section>

      <section data-mr-pane="review" aria-label="Merge request review" className={cn('flex min-h-0 min-w-0 flex-col overflow-hidden bg-background',
        layout !== 'wide' && visiblePane !== 'review' && 'hidden')}>
        {selectedMr ? (
          <MrReadAccess.Provider value={canReview}>
            <MrReviewHeader
              mr={selectedMr}
              perspective={perspective}
              onPerspectiveChange={setPerspective}
            />
            {!canReview && (
              <div role="status" className="flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2 text-xs text-muted-foreground">
                <span>{detailQuery.isError
                  ? 'Could not refresh this review. Saved content is read-only.'
                  : canRead ? 'Refreshing this review. Actions are paused until verified.'
                    : 'Saved review · reconnect this Space to refresh and take actions.'}</span>
                {canRead && detailQuery.isError && (
                  <Button variant="outline" size="sm" disabled={detailQuery.isFetching} onClick={() => void detailQuery.refetch()}>Retry review</Button>
                )}
              </div>
            )}
            {/* GitLab actions and review comments live in the right rail; the
                middle column is the review surface itself. Risk now shows on
                the Important changes tab rather than as a separate banner. */}
            <MrDetailTabs
              key={selectedKey}
              mr={selectedMr}
              runtimeUrl={runtimeUrl}
              perspective={perspective}
              checkoutPath={checkoutPath}
              buildTabRef={buildTabRef}
            />
          </MrReadAccess.Provider>
        ) : (
          <div className="flex flex-1 items-center justify-center p-6 text-center">
            <Card className="w-full max-w-md shadow-none">
              <CardHeader className="items-center gap-2">
                <div className="flex size-10 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                  <GitMerge className="size-5" />
                </div>
                <CardTitle className="text-sm">
                  Select a merge request
                </CardTitle>
                <CardDescription>
                  Pick a merge request to review its diff and pipeline.
                  {' '}Check it out in {activeSpace.name} to run agent actions.
                </CardDescription>
              </CardHeader>
            </Card>
          </div>
        )}
      </section>

      {/* Right rail: everything you *do* to the MR. The column owns the scroll
          and the divider so each panel below is just content. */}
      <section data-mr-pane="actions" aria-label="Merge request actions" className={cn('flex min-h-0 min-w-0 flex-col overflow-hidden',
        layout === 'wide' && 'border-l', layout !== 'wide' && visiblePane !== 'actions' && 'hidden')}>
      {selectedMr && canReview ? (
        <div key={`${activeSpace.generation}:${runtimeUrl}:${selectedKey}`} className="flex h-full min-h-0 flex-col bg-muted/10">
          <MrAgentLauncher
            key={selectedKey}
            mr={selectedMr}
            perspective={perspective}
            checkoutPath={checkoutPath}
            checkoutHost={checkoutHost}
            checkoutSection={
              <MrCheckoutBar
                mr={selectedMr}
                onCheckoutPathChange={handleCheckoutPathChange}
              />
            }
          >
            <MrActionsBar key={selectedKey} mr={selectedMr} onOpenBuild={openBuild} />
            {perspective === 'reviewer' ? (
              <MrReviewCommentsPanel mr={selectedMr} />
            ) : null}
          </MrAgentLauncher>
        </div>
      ) : (
        <div className="p-5 text-sm text-muted-foreground">
          {selectedMr ? 'Actions are paused until this Space and review are verified. Your saved review is still available.' : 'Select a merge request to take actions.'}
        </div>
      )}
      </section>
    </div></>,
  );
}
