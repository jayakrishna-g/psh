import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDebouncedValue } from '@tanstack/react-pacer';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PlugIcon,
  RefreshCwIcon,
  SearchIcon,
  SearchXIcon,
  SparklesIcon,
} from 'lucide-react';
import {
  isRuntimeConnectivityError,
  isRuntimeConnectivityErrorMessage,
  runtimeErrorMessage,
  runtimeJson,
} from 'cairnly-runtime-bindings/api';
import type { WorkspaceSummary } from 'cairnly-runtime-bindings/types';
import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/ui/select';
import { Label } from '@/ui/label';
import { PageHeader } from '@/ui/page-header';
import { SegmentedControl } from '@/ui/segmented-control';
import { Alert, AlertDescription } from '@/ui/alert';
import { queryKeys } from '@/lib/query-keys';
import { getElectronAPI, type RemoteWorkspaceWithStatus } from '@/lib/rpc';
import {
  useActiveWorkspaceId,
  useRuntimeStatus,
  useUser,
} from '@/providers/host-state-provider';
import { useCloudGatewayReachable } from '@/providers/cloud-account';
import { useActiveSpace } from '@/providers/space-provider';
import { useSpaceMarketplaceView } from '@/features/spaces/use-space-page-view';
import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';
import {
  catalogErrorsForSelection,
  useCatalog,
  type CatalogErrors,
} from '@/features/marketplace/hooks/use-catalog';
import { CatalogDetailDialog } from './CatalogDetailDialog';
import { InstallDialog } from './InstallDialog';
import { StoreSkillPage } from './StoreSkillPage';
import {
  CommunityInfiniteLoader,
  InstalledStrip,
  McpRows,
  SkillRows,
  StoreEmpty,
  StoreErrorBanners,
  StoreGroup,
  StoreRowSkeletons,
} from './StoreViews';
import {
  catalogMcpInstallKey,
  installedSkillKey,
  type CatalogItem,
  type CatalogKindFilter,
  type CatalogMcpItem,
  type CatalogSkillItem,
  type InstalledCatalogItem,
} from '@/features/marketplace/lib/catalog';
import {
  catalogItemForInstalled,
  installedForKind,
  installedSkillUpdate,
  isSkillInstalled,
  reviewedInstallState,
  takenInEveryLocation,
  showsStoreEmpty,
} from '@/features/marketplace/lib/store';
import { useInstalledRevisions } from '@/features/marketplace/hooks/use-installed-revisions';
import type { InstallTarget } from '@/features/marketplace/hooks/use-install-mutation';
import { resolveSpaceWorkspaceId } from '@shared/space-types';

type WorkspaceOption = {
  id: string;
  label: string;
  kind: 'local' | 'ssh';
  workspaceRoot: string;
};

/** Search results per request; skills.sh pages its own ranking. */
const STORE_PAGE_SIZE = 50;
const KIND_FILTERS: Array<{ value: CatalogKindFilter; labelKey: string }> = [
  { value: 'skills', labelKey: 'filter_skills' },
  { value: 'mcp', labelKey: 'filter_mcp' },
];

const MARKETPLACE_SWITCHER_CLASS = 'w-fit justify-start overflow-x-auto';

const MARKETPLACE_SWITCHER_ITEM_CLASS = 'max-w-none px-3';

const EMPTY_STATE_ICONS = {
  skills: SparklesIcon,
  mcp: PlugIcon,
} as const;

const EMPTY_CATALOG_ERRORS: CatalogErrors = {};

function localWorkspaceOption(workspace: WorkspaceSummary): WorkspaceOption {
  return {
    id: workspace.id,
    label: workspace.label,
    kind: 'local',
    workspaceRoot: workspace.workspace_root,
  };
}

function remoteWorkspaceOption(workspace: RemoteWorkspaceWithStatus): WorkspaceOption {
  return {
    id: workspace.id,
    label: workspace.label,
    kind: 'ssh',
    workspaceRoot: workspace.remoteRoot,
  };
}

function sortWorkspaceOptions(items: WorkspaceOption[]): WorkspaceOption[] {
  return [...items].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'local' ? -1 : 1;
    return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
  });
}

function filterConnectivityErrors(errors: CatalogErrors): CatalogErrors {
  const entries = Object.entries(errors).filter(([, message]) =>
    message && !isRuntimeConnectivityErrorMessage(message),
  );
  return Object.fromEntries(entries) as CatalogErrors;
}

export function MarketplacePage() {
  const { activeSpace } = useActiveSpace();
  const user = useUser();
  const accountId = user?.id ?? user?.email ?? user?.username ?? user?.open_id ?? null;
  // Filters survive in the session view store, while debounce timers, dialogs
  // and pending refresh feedback never survive an account/machine handoff.
  return <SpaceMarketplacePage key={JSON.stringify([accountId, activeSpace.id])} accountId={accountId} />;
}

function SpaceMarketplacePage({ accountId }: { accountId: string | null }) {
  const { t } = useTranslation('marketplace');
  const queryClient = useQueryClient();
  const focusedWorkspaceId = useActiveWorkspaceId();
  const { activeSpace, runtimeUrl } = useActiveSpace();
  // The public catalogs don't need the gateway; it only matters once Cairnly Cloud is connected.
  const gatewayReachable = useCloudGatewayReachable();
  const runtimeStatus = useRuntimeStatus();
  const [view, updateView] = useSpaceMarketplaceView(activeSpace);
  const { kindFilter, search } = view;
  const [installation, setInstallation] = useState<{ target: InstallTarget; scope: string } | null>(null);
  const [detailItem, setDetailItem] = useState<CatalogItem | InstalledCatalogItem | null>(null);
  const [skillDetail, setSkillDetail] = useState<CatalogSkillItem | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [debouncedSearch] = useDebouncedValue(search, { wait: 300 });
  const { data: localWorkspaces = [] } = useWorkspaces();
  const { data: storedRemoteWorkspaces = [] } = useQuery<RemoteWorkspaceWithStatus[]>({
    queryKey: queryKeys.remoteWorkspaces(),
    queryFn: () => getElectronAPI().listRemoteWorkspaces(),
    enabled: activeSpace.kind === 'ssh',
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const workspaceOptions = useMemo(
    () => sortWorkspaceOptions((activeSpace.kind === 'local'
      ? localWorkspaces.map(localWorkspaceOption)
      : storedRemoteWorkspaces.map(remoteWorkspaceOption))
      .filter((workspace) => activeSpace.workspaceIds.includes(workspace.id))),
    [activeSpace.kind, activeSpace.workspaceIds, localWorkspaces, storedRemoteWorkspaces],
  );

  // Resolve ID and path from the same current-Space option set, including while
  // catalogs load or projects disappear. Never forward a stale ID across hosts.
  const selectedWorkspaceId = resolveSpaceWorkspaceId({
    workspaceIds: workspaceOptions.map((workspace) => workspace.id),
    lastActiveWorkspaceId: activeSpace.lastActiveWorkspaceId,
  }, view.workspaceId, focusedWorkspaceId);

  const selectedWorkspace = workspaceOptions.find(
    (workspace) => workspace.id === selectedWorkspaceId,
  ) ?? null;
  const workspaceId = selectedWorkspaceId;
  const workspaceRoot = selectedWorkspace?.workspaceRoot ?? null;
  const workspaceLabel = selectedWorkspace?.label ?? null;
  const installScope = JSON.stringify([accountId, activeSpace.id, activeSpace.generation, runtimeUrl, workspaceId, workspaceRoot]);
  const installTarget = installation?.scope === installScope ? installation.target : null;

  useEffect(() => {
    setInstallation(null);
    setDetailItem(null);
    setSkillDetail(null);
  }, [installScope]);

  const catalog = useCatalog({
    runtimeUrl,
    workspaceId,
    workspacePath: workspaceRoot,
    query: debouncedSearch,
    pageSize: STORE_PAGE_SIZE,
    kindFilter,
  });
  const installDisabledReason = catalog.readOnly
    ? t(catalog.connected ? 'catalog_refresh_before_install' : 'catalog_connect_before_install')
    : undefined;
  // A detail opened on cached data follows the refreshed item, never retaining
  // an obsolete install reference once actions become available again.
  const currentDetailItem = detailItem
    ? [...catalog.skills, ...catalog.mcpServers, ...catalog.installed]
      .find(item => item.kind === detailItem.kind && item.id === detailItem.id) ?? null
    : null;
  const showCatalogConnectivityErrors = activeSpace.kind === 'ssh'
    ? Boolean(runtimeUrl)
    : gatewayReachable && runtimeStatus === 'ready';
  const selectedCatalogErrors = catalogErrorsForSelection(catalog.errors, kindFilter);
  const visibleCatalogErrors = showCatalogConnectivityErrors && !(catalog.hasCachedData && catalog.refreshFailed)
    ? filterConnectivityErrors(selectedCatalogErrors)
    : EMPTY_CATALOG_ERRORS;
  const installedForTab = useMemo(
    () => installedForKind(catalog.installed, kindFilter, search),
    [catalog.installed, kindFilter, search],
  );
  const allCatalogSkills = catalog.skills;

  const kindOptions = useMemo(
    () => KIND_FILTERS.map((item) => ({
      value: item.value,
      label: t(item.labelKey),
    })),
    [t],
  );

  const installedSkillKeys = useMemo(
    () =>
      new Set(
        catalog.installed
          .filter((item) => item.kind === 'installed-skill')
          .map((item) => installedSkillKey(item.display_name)),
      ),
    [catalog.installed],
  );
  const installedMcpKeys = useMemo(
    () =>
      new Set(
        catalog.installed
          .filter((item) => item.kind === 'installed-mcp' && item.scope !== 'runtime')
          .map((item) => item.display_name.toLowerCase()),
      ),
    [catalog.installed],
  );
  const installedRevisions = useInstalledRevisions(runtimeUrl, workspaceRoot).data;
  const reviewedState = useCallback(
    (item: CatalogSkillItem) => reviewedInstallState(item, installedRevisions, catalog.installed),
    [catalog.installed, installedRevisions],
  );
  const skillInstalled = useCallback(
    (item: CatalogSkillItem) => {
      // Reviewed skills go by the lock files once they've loaded.
      if (item.reviewed && installedRevisions) return reviewedState(item)?.kind === 'installed';
      return isSkillInstalled(item, installedSkillKeys);
    },
    [installedRevisions, installedSkillKeys, reviewedState],
  );
  const skillUpdate = useCallback(
    (item: CatalogSkillItem) => {
      const state = reviewedState(item);
      return state && (state.kind === 'update_available' || state.kind === 'different_version' || state.kind === 'unverified')
        ? state.kind
        : undefined;
    },
    [reviewedState],
  );
  // Another skill's lock entry owns the folder name in every location the
  // picker offers: installing would only fail, so say why instead. Taken in
  // just one, the install dialog offers the other.
  const skillInstallDisabledReason = useCallback(
    (item: CatalogSkillItem) => {
      if (installDisabledReason) return installDisabledReason;
      return item.reviewed && takenInEveryLocation(reviewedState(item), Boolean(workspaceRoot))
        ? t('install_name_taken', { name: item.reviewed.install_name })
        : undefined;
    },
    [installDisabledReason, reviewedState, t, workspaceRoot],
  );
  const installedUpdate = useCallback(
    (item: InstalledCatalogItem) => installedSkillUpdate(item, allCatalogSkills, installedRevisions),
    [allCatalogSkills, installedRevisions],
  );
  const mcpInstalled = useCallback(
    (item: CatalogMcpItem) => installedMcpKeys.has(catalogMcpInstallKey(item)),
    [installedMcpKeys],
  );

  const mainRef = useRef<HTMLElement>(null);
  // Opening a skill page starts at the top; going back returns to where the
  // list was, even many pages into skills.sh.
  const listScrollTop = useRef(0);
  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    if (skillDetail) main.scrollTo?.({ top: 0 });
    else requestAnimationFrame(() => main.scrollTo?.({ top: listScrollTop.current }));
  }, [skillDetail]);

  const refresh = async () => {
    if (!runtimeUrl || !catalog.connected) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      await runtimeJson(runtimeUrl, '/api/store/refresh', { method: 'POST' });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.catalogSkillsSh(runtimeUrl) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.catalogMcpRegistry(runtimeUrl) }),
      ]);
    } catch (err) {
      const message = runtimeErrorMessage(err, t('refresh_failed'));
      setRefreshError(isRuntimeConnectivityError(err) ? null : message);
    } finally {
      setRefreshing(false);
    }
  };

  const openInstall = (item: CatalogItem) => {
    if (catalog.readOnly) return;
    if (
      item.kind === 'mcp-server' &&
      (item.runtime_managed || item.readonly || item.enabled_by_default || item.installable === false)
    ) return;
    if (item.kind === 'skill') {
      const state = reviewedState(item);
      // An update replaces the copy where it's installed.
      const update = state && 'scope' in state && state.kind !== 'installed' ? state.scope : undefined;
      setInstallation({
        target: {
          kind: 'skill',
          item,
          update,
          replaceUnowned: state?.kind === 'unverified',
          takenScopes: state?.kind === 'taken' ? state.scopes : undefined,
        },
        scope: installScope,
      });
    }
    if (item.kind === 'mcp-server') setInstallation({ target: { kind: 'mcp-server', item }, scope: installScope });
  };

  // Update the copy in the installed row's own location.
  const updateInstalled = (item: InstalledCatalogItem) => {
    const update = installedUpdate(item);
    if (catalog.readOnly || !update) return;
    setInstallation({ target: { kind: 'skill', item: update.item, update: update.scope }, scope: installScope });
  };

  const openItem = (item: CatalogItem) => {
    if (item.kind === 'skill') {
      listScrollTop.current = mainRef.current?.scrollTop ?? 0;
      setSkillDetail(item);
    } else setDetailItem(item);
  };

  const openInstalled = (item: InstalledCatalogItem) => {
    const listing = catalogItemForInstalled(item, allCatalogSkills, catalog.mcpServers);
    if (listing) openItem(listing);
    else setDetailItem(item);
  };

  const searching = Boolean(search.trim());
  // A search that matches only installed items shows just those: "No items
  // found" under them would contradict the list above.
  const storeEmpty = !showsStoreEmpty({ searching, installedMatches: installedForTab.length }) ? null : searching ? (
    <StoreEmpty
      icon={SearchXIcon}
      title={t('no_items_found')}
      description={catalog.skippedForShortQuery ? t('community_min_query') : t('empty_search_hint')}
    />
  ) : (
    <StoreEmpty
      icon={EMPTY_STATE_ICONS[kindFilter]}
      title={t(`empty_${kindFilter}_title`)}
      description={t(`empty_${kindFilter}_hint`)}
    />
  );

  // One list per category, searched and paged by its catalog: skills.sh for
  // Skills, the Official MCP Registry for MCP.
  const renderList = () => {
    const items: CatalogItem[] = kindFilter === 'skills' ? catalog.skills : catalog.mcpServers;
    if (items.length === 0 && catalog.listLoading) return <StoreRowSkeletons />;
    if (items.length === 0 && !catalog.hasMore) return storeEmpty;
    return (
      <StoreGroup
        id={kindFilter === 'skills' ? 'skills-sh' : 'mcp-registry'}
        title={t(kindFilter === 'skills' ? 'group_skills_sh' : 'group_mcp_registry')}
        count={searching || !catalog.hasMore ? items.length : catalog.total ?? null}
      >
        {kindFilter === 'skills' ? (
          <SkillRows
            items={catalog.skills}
            isInstalled={skillInstalled}
            updateFor={skillUpdate}
            onInstall={openInstall}
            onOpen={openItem}
            installDisabledReason={skillInstallDisabledReason}
          />
        ) : (
          <McpRows
            items={catalog.mcpServers}
            isInstalled={mcpInstalled}
            onInstall={openInstall}
            onOpen={openItem}
            installDisabledReason={installDisabledReason}
          />
        )}
        <CommunityInfiniteLoader
          kind={kindFilter}
          loading={catalog.fetchingNextPage}
          hasMore={catalog.hasMore}
          failed={catalog.loadMoreFailed}
          onLoadMore={catalog.loadMore}
        />
      </StoreGroup>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <PageHeader
        title={t('discover')}
        description={t('tagline')}
        action={(
          <Button
            variant="outline"
            size="sm"
            className="h-8 shrink-0 text-xs"
            onClick={() => void refresh()}
            disabled={refreshing || !catalog.connected}
          >
            <RefreshCwIcon size="1em" data-icon="inline-start" className={refreshing ? 'animate-spin' : undefined} />
            {t('refresh')}
          </Button>
        )}
      />
      <main ref={mainRef} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[960px] flex-col gap-6 px-6 py-6">
          {(catalog.hasCachedData || !catalog.connected) && (
            <Alert role="status" aria-live="polite" data-catalog-cache className="py-2.5">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
                <span>{t(catalog.hasCachedData
                  ? catalog.refreshingCache ? 'catalog_cache_refreshing'
                    : catalog.refreshFailed && catalog.connected
                      // "This computer" doesn't read as a place to refresh; only remote Spaces are named.
                      ? activeSpace.kind === 'local' ? 'catalog_cache_refresh_failed_local' : 'catalog_cache_refresh_failed'
                      : 'catalog_cache_saved'
                  : 'catalog_space_offline', { name: activeSpace.name })}</span>
                {catalog.hasCachedData && catalog.refreshFailed && catalog.connected && (
                  <Button variant="outline" size="sm" disabled={catalog.refreshingCache} onClick={catalog.retryRefresh}>
                    {t('catalog_retry_refresh')}
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          )}

          {skillDetail ? (
            <StoreSkillPage
              item={skillDetail}
              installed={skillInstalled(skillDetail)}
              update={skillUpdate(skillDetail)}
              installDisabledReason={skillInstallDisabledReason(skillDetail)}
              onBack={() => setSkillDetail(null)}
              onInstall={openInstall}
            />
          ) : (
            <>
            <div className="flex w-full min-w-0 flex-col gap-2 sm:flex-row">
              <div className="flex min-w-0 items-center gap-2 sm:w-72 sm:shrink-0">
                <Label htmlFor="marketplace-project" className="shrink-0 text-xs text-muted-foreground">{t('workspace')}</Label>
                <Select value={workspaceId ?? ''} disabled={workspaceOptions.length === 0}
                  onValueChange={(id) => updateView(view => ({ ...view, workspaceId: id }))}>
                  <SelectTrigger id="marketplace-project" aria-label={t('workspace_select_aria')} className="min-w-0 bg-background shadow-none">
                    <SelectValue placeholder={t('no_workspace_in_space')} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectLabel>{t('projects_in_space', { space: activeSpace.name })}</SelectLabel>
                      {workspaceOptions.map((workspace) => (
                        <SelectItem key={workspace.id} value={workspace.id} title={workspace.workspaceRoot}>
                          {workspace.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
              <div className="relative min-w-0 flex-1">
                <SearchIcon className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={search}
                  onChange={(event) => updateView(view => ({ ...view, search: event.target.value }))}
                  placeholder={t('search_placeholder')}
                  className="h-9 bg-background pl-9 shadow-none"
                />
              </div>
            </div>

              <SegmentedControl
                value={kindFilter}
                options={kindOptions}
                onValueChange={(next) => updateView(view => ({ ...view, kindFilter: next }))}
                ariaLabel={t('item_type_aria')}
                className={MARKETPLACE_SWITCHER_CLASS}
                itemClassName={MARKETPLACE_SWITCHER_ITEM_CLASS}
              />

              {refreshError && showCatalogConnectivityErrors ? (
                <Alert variant="destructive">
                  <AlertDescription>{refreshError}</AlertDescription>
                </Alert>
              ) : null}

              <StoreErrorBanners errors={visibleCatalogErrors} />

              <InstalledStrip
                items={installedForTab}
                iconFor={(item) => {
                  const listing = catalogItemForInstalled(item, allCatalogSkills, catalog.mcpServers);
                  return listing?.icon ?? null;
                }}
                onOpen={openInstalled}
                updateFor={(item) => installedUpdate(item)?.kind}
                onUpdate={updateInstalled}
                updateDisabledReason={installDisabledReason}
              />

              <section className="flex flex-col gap-6" aria-label={t(`filter_${kindFilter}`)}>
                {renderList()}
              </section>
            </>
          )}
        </div>
      </main>

      <CatalogDetailDialog
        key={`details:${installScope}`}
        item={currentDetailItem}
        installed={currentDetailItem?.kind === 'mcp-server' ? mcpInstalled(currentDetailItem) : false}
        installDisabledReason={installDisabledReason}
        onClose={() => setDetailItem(null)}
        onInstall={(item) => {
          setDetailItem(null);
          openInstall(item);
        }}
      />

      <InstallDialog
        key={installScope}
        target={catalog.readOnly ? null : installTarget}
        runtimeUrl={catalog.readOnly ? null : runtimeUrl}
        workspaceId={workspaceId}
        workspaceRoot={workspaceRoot}
        workspaceLabel={workspaceLabel}
        onClose={() => setInstallation(null)}
      />
    </div>
  );
}
