import { useMemo } from 'react';
import { useMrSpaceQuery } from '../hooks/use-mr-space-query';
import {
  ArrowUpDown,
  ChevronDown,
  ChevronRight,
  ChevronsDown,
  ChevronsUp,
  ExternalLink,
  FolderGit2,
  GitMerge,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { Input } from '@/ui/input';
import { Skeleton } from '@/ui/skeleton';
import { Badge } from '@/ui/badge';
import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import { Button } from '@/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/ui/collapsible';
import { ScrollArea } from '@/ui/scroll-area';
import { Separator } from '@/ui/separator';
import { ToggleGroup, ToggleGroupItem } from '@/ui/toggle-group';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/ui/hover-card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { useDebouncedValue } from '@tanstack/react-pacer';
import { useActiveSpace } from '@/providers/space-provider';
import { useSpaceMrHubView } from '@/features/spaces/use-space-page-view';
import type { MrSortOrder } from '@/features/spaces/space-view-state';
import { fetchMrList } from '../api';
import type { MrListScope } from '../lib/mr-perspective';
import type { MergeRequestSummary } from '../types';
import { GitlabAccountFooter } from './GitlabAccountFooter';

type SortOrder = MrSortOrder;

const SCOPE_ORDER: MrListScope[] = ['created_by_me', 'assigned_to_me', 'all'];

const SCOPE_LABELS: Record<MrListScope, string> = {
  assigned_to_me: 'To review',
  created_by_me: 'Mine',
  all: 'All',
};

const SCOPE_DESCRIPTIONS: Record<MrListScope, string> = {
  assigned_to_me: 'Merge requests assigned to me',
  created_by_me: 'Merge requests I created',
  all: 'All merge requests',
};

const SORT_LABELS: Record<SortOrder, string> = {
  updated_desc: 'Recently updated',
  updated_asc: 'Oldest updated',
  project_asc: 'Project A–Z',
  project_desc: 'Project Z–A',
};

interface MrListPanelProps {
  canRead?: boolean;
  scope: MrListScope;
  onScopeChange: (scope: MrListScope) => void;
  selectedKey: string | null;
  onSelect: (mr: MergeRequestSummary) => void;
}

export function makeMrKey(mr: MergeRequestSummary): string {
  return `${mr.project_id}!${mr.iid}`;
}

function projectLabel(mr: MergeRequestSummary): string {
  return (mr.references?.full || `project-${mr.project_id}`).split('!')[0];
}

function relTime(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const diff = Date.now() - t;
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function matchesLocalFilter(mr: MergeRequestSummary, q: string): boolean {
  const hay = [
    mr.title,
    mr.references?.full,
    mr.source_branch,
    mr.target_branch,
    mr.author?.username,
    String(mr.iid),
    `!${mr.iid}`,
    ...(mr.labels || []),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

export function MrListPanel({
  canRead = true,
  scope,
  onScopeChange,
  selectedKey,
  onSelect,
}: MrListPanelProps) {
  const { activeSpace, runtimeUrl } = useActiveSpace();
  const [{ search, sortOrder, collapsedProjects }, updateView] = useSpaceMrHubView(activeSpace);
  const setSearch = (search: string) => updateView(view => ({ ...view, search }));
  const setSortOrder = (sortOrder: SortOrder) => updateView(view => ({ ...view, sortOrder }));
  const collapsed = useMemo(() => new Set(collapsedProjects), [collapsedProjects]);
  const [debouncedSearch] = useDebouncedValue(search, { wait: 250 });
  const serverSearch = debouncedSearch.trim();

  const query = useMrSpaceQuery({
    // Search is a projection of this scope's last-known rows. It never changes
    // query truth: current requests still have their exact search in the key.
    resource: ['list', scope],
    queryKey: ['mr-hub', 'list', runtimeUrl, scope, serverSearch],
    queryFn: () =>
      runtimeUrl
        ? fetchMrList(runtimeUrl, {
            scope,
            state: 'opened',
            per_page: 100,
            search: serverSearch || undefined,
            // All browse: up to 5×100; search: 2 pages; personal tabs: 2 pages.
            max_pages: serverSearch ? 2 : scope === 'all' ? 5 : 2,
          })
        : Promise.resolve({ items: [], count: 0, truncated: false }),
    enabled: !!runtimeUrl && canRead,
    staleTime: 30_000,
  });

  const mrs = useMemo(() => query.data?.items ?? [], [query.data]);
  const truncated = Boolean(query.data?.truncated);

  // While the debounced server search catches up, filter the last results
  // locally so typing feels instant. Once settled, trust GitLab's search
  // results (they already match title); still allow local extras like !iid.
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return mrs;
    if (!query.isCachedData && serverSearch && search.trim() === serverSearch) {
      // Server already narrowed by title; keep everything unless the user
      // typed something that only matches branch/author/iid locally.
      return mrs;
    }
    return mrs.filter((mr) => matchesLocalFilter(mr, q));
  }, [mrs, search, serverSearch, query.isCachedData]);

  const grouped = useMemo(() => {
    const map = new Map<string, MergeRequestSummary[]>();
    for (const mr of filtered) {
      const key = projectLabel(mr);
      const list = map.get(key);
      if (list) list.push(mr);
      else map.set(key, [mr]);
    }
    return (
      Array.from(map.entries())
        .map(
          ([k, items]) =>
            [
              k,
              items
                .slice()
                .sort((a, b) =>
                  sortOrder === 'updated_asc'
                    ? a.updated_at.localeCompare(b.updated_at)
                    : b.updated_at.localeCompare(a.updated_at),
                ),
            ] as const,
        )
        // Recency is the default; the menu can switch both repository and MR
        // ordering. Equal timestamps fall back to the project label so order
        // stays stable.
        .sort((a, b) => {
          if (sortOrder === 'project_asc') return a[0].localeCompare(b[0]);
          if (sortOrder === 'project_desc') return b[0].localeCompare(a[0]);
          if (sortOrder === 'updated_asc') {
            const byOldest = a[1][0].updated_at.localeCompare(
              b[1][0].updated_at,
            );
            return byOldest !== 0 ? byOldest : a[0].localeCompare(b[0]);
          }
          const byRecency = b[1][0].updated_at.localeCompare(
            a[1][0].updated_at,
          );
          return byRecency !== 0 ? byRecency : a[0].localeCompare(b[0]);
        })
    );
  }, [filtered, sortOrder]);

  const toggle = (k: string) =>
    updateView((view) => {
      const next = new Set(view.collapsedProjects);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return { ...view, collapsedProjects: [...next] };
    });

  const allCollapsed =
    grouped.length > 0 && grouped.every(([project]) => collapsed.has(project));
  const toggleAllProjects = () => {
    updateView(view => ({ ...view, collapsedProjects: allCollapsed ? [] : grouped.map(([project]) => project) }));
  };

  const searching = Boolean(serverSearch) && query.isFetching;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background">
      <div className="flex items-center justify-between gap-2 px-4 pb-1 pt-3">
        <ToggleGroup
          type="single"
          value={scope}
          onValueChange={(value) =>
            value && onScopeChange(value as MrListScope)
          }
          size="sm"
          variant="default"
          className="grid min-w-0 flex-1 grid-cols-3"
          aria-label="Merge request scope"
        >
          {SCOPE_ORDER.map((v) => (
            <ToggleGroupItem
              key={v}
              value={v}
              title={SCOPE_DESCRIPTIONS[v]}
              className="h-7 w-full px-2 text-xs"
            >
              {SCOPE_LABELS[v]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={() => query.refetch()}
          disabled={!canRead || !activeSpace.connected || query.isFetching}
          title="Refresh"
          aria-label="Refresh merge requests"
        >
          <RefreshCw
            className={query.isFetching ? 'animate-spin' : undefined}
          />
        </Button>
      </div>

      <div className="border-b border-border/70 px-4 pb-3 pt-1.5">
        <div className="flex items-center gap-1">
          <div className="relative min-w-0 flex-1">
            <Search className="absolute left-2 top-1/2 size-3 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search title, MR-209, !iid, path…"
              className="h-8 pl-7 pr-7 text-xs"
            />
            {search ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() => setSearch('')}
                className="absolute right-0.5 top-1/2 -translate-y-1/2"
                title="Clear"
                aria-label="Clear search"
              >
                <X />
              </Button>
            ) : null}
          </div>

          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            className="size-8 shrink-0"
            onClick={toggleAllProjects}
            title={
              allCollapsed
                ? 'Expand all repositories'
                : 'Collapse all repositories'
            }
            aria-label={
              allCollapsed
                ? 'Expand all repositories'
                : 'Collapse all repositories'
            }
            disabled={grouped.length === 0}
          >
            {allCollapsed ? (
              <ChevronsDown data-icon="inline-start" />
            ) : (
              <ChevronsUp data-icon="inline-start" />
            )}
          </Button>

          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  className="size-8 shrink-0"
                  title={`Sort: ${SORT_LABELS[sortOrder]}`}
                  aria-label={`Sort merge requests: ${SORT_LABELS[sortOrder]}`}
                />
              }
            >
              <ArrowUpDown data-icon="inline-start" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuGroup>
                <DropdownMenuLabel className="text-xs">
                  Sort merge requests
                </DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={sortOrder}
                  onValueChange={(value) => setSortOrder(value as SortOrder)}
                >
                  {(
                    Object.entries(SORT_LABELS) as Array<[SortOrder, string]>
                  ).map(([value, label]) => (
                    <DropdownMenuRadioItem
                      key={value}
                      value={value}
                      className="text-xs"
                    >
                      {label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {truncated && !serverSearch ? (
          <p className="mt-1.5 px-0.5 text-xs text-muted-foreground">
            Showing newest {mrs.length} open MRs — search to find older ones.
          </p>
        ) : null}
        {searching ? (
          <p className="mt-1.5 px-0.5 text-xs text-muted-foreground">
            Searching GitLab…
          </p>
        ) : null}
      </div>

      {query.isError && query.data ? (
        <div className="px-4 py-2"><Alert role="status"><AlertTitle>Could not refresh merge requests</AlertTitle><AlertDescription>Saved results remain available. Use Refresh to try again.</AlertDescription></Alert></div>
      ) : query.data && query.readOnly ? (
        <p role="status" className="px-4 py-2 text-xs text-muted-foreground">Saved results · search filters only the previously loaded merge requests.</p>
      ) : null}

      <ScrollArea className="min-h-0 flex-1">
        {query.isPending && query.isFetching && !query.data ? (
          <div className="p-2 flex flex-col gap-2">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-[56px] rounded-md" />
            ))}
          </div>
        ) : query.isError && !query.data ? (
          <div className="p-3">
            <Alert variant="destructive">
              <AlertTitle>Could not load merge requests</AlertTitle>
              <AlertDescription>
                {(query.error as Error)?.message ||
                  'Failed to load merge requests'}
              </AlertDescription>
            </Alert>
          </div>
        ) : !query.data && !canRead ? (
          <div className="p-3"><Alert role="status"><AlertDescription>Connect this Space to load merge requests.</AlertDescription></Alert></div>
        ) : grouped.length === 0 ? (
          <div className="p-3">
            <Alert>
              <GitMerge />
              <AlertTitle>
                {search ? `No MRs match "${search}"` : 'No open merge requests'}
              </AlertTitle>
              {search ? (
                <AlertDescription>
                  Try a title, <code>group/project!iid</code>, or a GitLab MR
                  URL.
                </AlertDescription>
              ) : null}
            </Alert>
          </div>
        ) : (
          <ul className="flex w-0 min-w-full max-w-full flex-col gap-3 overflow-hidden p-2">
            {grouped.map(([project, items]) => {
              const isCollapsed = collapsed.has(project);
              return (
                <li key={project}>
                  <Collapsible
                    open={!isCollapsed}
                    onOpenChange={() => toggle(project)}
                  >
                    <CollapsibleTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 w-full justify-start gap-1.5 px-1.5 text-xs uppercase tracking-wide text-muted-foreground"
                        />
                      }
                    >
                      {isCollapsed ? <ChevronRight /> : <ChevronDown />}
                      <FolderGit2 />
                      <span className="truncate text-2xs font-semibold">
                        {project}
                      </span>
                      <Badge
                        variant="secondary"
                        className="ml-auto h-4 px-1 text-xs"
                      >
                        {items.length}
                      </Badge>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      <ul className="flex flex-col pl-1">
                        {items.map((mr) => {
                          const key = makeMrKey(mr);
                          const active = key === selectedKey;
                          return (
                            <li key={key}>
                              <HoverCard openDelay={250} closeDelay={150}>
                                <HoverCardTrigger
                                  render={
                                    <Button
                                      type="button"
                                      variant={active ? 'secondary' : 'ghost'}
                                      onClick={() => onSelect(mr)}
                                      className="h-auto w-full min-w-0 overflow-hidden flex-col items-stretch gap-0.5 px-2.5 py-2 text-left whitespace-normal"
                                    />
                                  }
                                >
                                  <p className="w-full truncate text-xs font-medium leading-snug">
                                    {mr.title}
                                  </p>
                                  <div className="flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
                                    <span className="shrink-0">
                                      !{mr.iid}
                                    </span>
                                    {mr.author?.username ? (
                                      <span className="truncate">
                                        · {mr.author.username}
                                      </span>
                                    ) : null}
                                    <span className="ml-auto shrink-0">
                                      {relTime(mr.updated_at)}
                                    </span>
                                  </div>
                                  {mr.draft ? (
                                    <div className="mt-0.5">
                                      <Badge
                                        variant="outline"
                                        className="h-4 px-1 text-xs uppercase tracking-wide"
                                      >
                                        Draft
                                      </Badge>
                                    </div>
                                  ) : null}
                                </HoverCardTrigger>
                                <HoverCardContent
                                  side="right"
                                  align="start"
                                  sideOffset={8}
                                  className="w-80"
                                >
                                  <div className="flex flex-col gap-3">
                                    <div className="flex flex-col gap-1">
                                      <div className="flex items-start gap-2">
                                        <p className="min-w-0 flex-1 text-sm font-semibold leading-snug">
                                          {mr.title}
                                        </p>
                                        <Badge
                                          variant={
                                            mr.draft ? 'outline' : 'secondary'
                                          }
                                        >
                                          {mr.draft ? 'Draft' : mr.state}
                                        </Badge>
                                      </div>
                                      <p className="font-mono text-xs text-muted-foreground">
                                        {mr.references?.full ||
                                          `${project}!${mr.iid}`}
                                      </p>
                                    </div>

                                    <div className="flex flex-wrap items-center gap-1 text-xs">
                                      <Badge
                                        variant="secondary"
                                        className="max-w-full font-mono font-normal"
                                      >
                                        {mr.source_branch}
                                      </Badge>
                                      <span className="text-muted-foreground">
                                        →
                                      </span>
                                      <Badge
                                        variant="secondary"
                                        className="max-w-full font-mono font-normal"
                                      >
                                        {mr.target_branch}
                                      </Badge>
                                    </div>

                                    <Separator />

                                    <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                                      <div className="min-w-0">
                                        <dt className="text-muted-foreground">
                                          Author
                                        </dt>
                                        <dd className="truncate font-medium">
                                          {mr.author?.name ||
                                            mr.author?.username ||
                                            'Unknown'}
                                        </dd>
                                      </div>
                                      <div>
                                        <dt className="text-muted-foreground">
                                          Updated
                                        </dt>
                                        <dd className="font-medium">
                                          {relTime(mr.updated_at)}
                                        </dd>
                                      </div>
                                      <div>
                                        <dt className="text-muted-foreground">
                                          Created
                                        </dt>
                                        <dd className="font-medium">
                                          {relTime(mr.created_at)}
                                        </dd>
                                      </div>
                                      <div>
                                        <dt className="text-muted-foreground">
                                          MR
                                        </dt>
                                        <dd className="font-medium">
                                          !{mr.iid}
                                        </dd>
                                      </div>
                                    </dl>

                                    {mr.labels && mr.labels.length > 0 ? (
                                      <div className="flex flex-wrap gap-1">
                                        {mr.labels.slice(0, 5).map((label) => (
                                          <Badge
                                            key={label}
                                            variant="outline"
                                            className="font-normal"
                                          >
                                            {label}
                                          </Badge>
                                        ))}
                                        {mr.labels.length > 5 ? (
                                          <Badge variant="secondary">
                                            +{mr.labels.length - 5}
                                          </Badge>
                                        ) : null}
                                      </div>
                                    ) : null}

                                    <Button
                                      variant="outline"
                                      size="sm"
                                      className="w-full"
                                      render={<a href={mr.web_url} target="_blank" rel="noreferrer noopener" />}
                                    >
                                      Open in GitLab
                                      <ExternalLink data-icon="inline-end" />
                                    </Button>
                                  </div>
                                </HoverCardContent>
                              </HoverCard>
                            </li>
                          );
                        })}
                      </ul>
                    </CollapsibleContent>
                  </Collapsible>
                </li>
              );
            })}
          </ul>
        )}
      </ScrollArea>

      <GitlabAccountFooter />
    </div>
  );
}
