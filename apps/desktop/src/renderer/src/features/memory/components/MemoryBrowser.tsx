import { createPortal } from 'react-dom';
import {
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { FileTextIcon, PanelLeftCloseIcon, PanelLeftOpenIcon, RefreshCwIcon } from 'lucide-react';
import {
  getGlobalMemoryFile,
  getWorkspaceMemoryFile,
  listGlobalMemory,
  listWorkspaceMemory,
} from 'cairnly-runtime-bindings/api';
import type {
  MemoryScope,
  WorkspaceMemoryFileItem,
  WorkspaceMemoryFileResponse,
} from 'cairnly-runtime-bindings/types';
import { MarkdownResponse } from '@/features/chat/components/message-bubble/markdown-response';
import {
  TreeSurface,
  type TreeSurfaceItem,
} from '@/features/files/components/TreeSurface';
import { queryKeys } from '@/lib/query-keys';
import { spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';
import { useSpaceMemoryView } from '@/features/spaces/use-space-page-view';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import type { SpaceSummary } from '@shared/space-types';
import { cn } from '@/lib/utils';
import { Alert, AlertDescription } from '@/ui/alert';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import { Skeleton } from '@/ui/skeleton';

type MemoryBrowserProps = {
  runtimeUrl: string | null;
  scope: MemoryScope;
  workspaceId?: string;
  resolveRuntimeUrl?: () => Promise<string>;
  title: string;
  description: string;
  className?: string;
  /** undefined renders standalone; null keeps navigation without an open document tab. */
  contentTarget?: HTMLDivElement | null;
  /** Navigation and its document can occupy independently visible surfaces. */
  navigationVisible?: boolean;
  contentVisible?: boolean;
  onNavigate?: () => void;
};

type MemoryTreeItem = TreeSurfaceItem &
  Omit<WorkspaceMemoryFileItem, 'path'> & {
    scope: MemoryScope;
    memoryPath: string;
  };

const MEMORY_INDEX_PATH = 'MEMORY.md';

function safeTreeName(value: string, fallback: string): string {
  return value.replace(/[\\/]/g, ' / ').trim() || fallback;
}

function scopedKey(scope: MemoryScope, path: string): string {
  return `${scope}:${path}`;
}

function memoryTreePath(
  scope: MemoryScope,
  item: WorkspaceMemoryFileItem,
  labels: {
    personal: string;
    workspace: string;
    index: string;
    collected: string;
    fallback: string;
  },
): string {
  const root = scope === 'global' ? labels.personal : labels.workspace;
  if (item.path === MEMORY_INDEX_PATH) return `${root}/${labels.index}`;
  const name = safeTreeName(
    item.name || item.path.replace(/\.md$/, ''),
    labels.fallback,
  );
  return `${root}/${labels.collected}/${name}`;
}

function localMemoryPathFromHref(href: string): string | null {
  const rawPath = href.split('#')[0]?.trim();
  if (!rawPath || /^[a-z][a-z0-9+.-]*:/i.test(rawPath)) return null;
  try {
    return decodeURIComponent(rawPath).replace(/^\.?\//, '');
  } catch {
    return rawPath.replace(/^\.?\//, '');
  }
}

function normalizeMemoryMarkdownLinks(
  markdown: string,
  knownPaths: ReadonlySet<string>,
): string {
  return markdown.replace(
    /\]\(([^)\s]+)(#[^)]+)?\)/g,
    (match, href: string, hash = '') => {
      const path = localMemoryPathFromHref(href);
      if (
        !path ||
        !knownPaths.has(path) ||
        href.startsWith('./') ||
        href.startsWith('/')
      ) {
        return match;
      }
      return `](./${path}${hash})`;
    },
  );
}

export function MemoryBrowser(props: MemoryBrowserProps) {
  const { activeSpace, spaces } = useActiveSpace();
  const user = useUser();
  const accountId = user?.id ?? user?.email ?? user?.username ?? user?.open_id;
  // Retained project panes follow their owning machine, not the selected Space.
  const space = props.scope === 'global' ? activeSpace
    : spaces.find(candidate => candidate.workspaceIds.includes(props.workspaceId ?? ''));
  if (!accountId || !space) return null;
  return <SpaceMemoryBrowser {...props} accountId={accountId} space={space}
    key={JSON.stringify([accountId, space.id, props.scope, props.workspaceId])} />;
}

function SpaceMemoryBrowser({
  runtimeUrl,
  scope,
  workspaceId,
  resolveRuntimeUrl,
  title,
  description,
  className,
  contentTarget,
  navigationVisible = true,
  contentVisible = true,
  onNavigate,
  accountId,
  space,
}: MemoryBrowserProps & { accountId: string; space: SpaceSummary }) {
  const { t } = useTranslation('chat');
  const queryClient = useQueryClient();
  const [{ selectedKey, treeCollapsed: isTreeCollapsed }, updateView] = useSpaceMemoryView(space, scope === 'global' ? null : workspaceId ?? null);
  const setSelectedKey = useCallback((selectedKey: string | null) => {
    updateView(view => ({ ...view, selectedKey }));
  }, [updateView]);
  const docked = contentTarget !== undefined;
  const documentOpen = !docked || Boolean(contentTarget);
  const connected = Boolean(runtimeUrl && space.connected && runtimeUrl === space.runtimeUrl);
  const visible = useConversationVisible();
  const documentVisible = visible && documentOpen && contentVisible;
  // Even without navigation, the open document needs its index to validate
  // paths and links. A retained but hidden outlet alone must not keep it live.
  const indexVisible = visible && (navigationVisible || documentVisible);

  const resolveUrl = useCallback(async () => {
    if (!runtimeUrl) throw new Error(t('runtime_not_available_workspace'));
    if (resolveRuntimeUrl && await resolveRuntimeUrl() !== runtimeUrl) {
      // A session lookup may race a tunnel replacement. Never cache its response
      // under the old endpoint/generation; the new Space projection will retry.
      throw new Error(t('memory_endpoint_changed'));
    }
    return runtimeUrl;
  }, [resolveRuntimeUrl, runtimeUrl, t]);

  const indexKey =
    scope === 'global'
      ? queryKeys.globalMemoryIndex(runtimeUrl)
      : queryKeys.workspaceMemoryIndex(runtimeUrl, workspaceId ?? null);
  const indexOptions = spaceCachedQueryOptions({
    queryClient,
    scope: { accountId, spaceId: space.id, resource: ['memory', scope, workspaceId ?? null, 'index'] },
    generation: space.generation,
    queryKey: indexKey,
    queryFn: async (signal) => {
      const url = await resolveUrl();
      signal.throwIfAborted();
      if (scope === 'global') return listGlobalMemory(url);
      if (!workspaceId)
        throw new Error('Workspace memory requires a workspace ID.');
      return listWorkspaceMemory(url, workspaceId);
    },
    enabled: indexVisible && connected && (scope === 'global' || Boolean(workspaceId)),
  });
  const indexQuery = useSpaceCachedQuery({
    ...indexOptions,
    staleTime: 5_000,
    refetchInterval: indexVisible && connected ? 5_000 : false,
    refetchOnWindowFocus: false,
  });
  const indexData = indexQuery.presentationData;

  const knownPaths = useMemo(
    () => new Set((indexData?.files ?? []).map((item) => item.path)),
    [indexData?.files],
  );
  const labels = useMemo(
    () => ({
      personal: t('personal_memory'),
      workspace: t('workspace_memory'),
      index: t('memory_index'),
      collected: t('collected_memories'),
      fallback: t('memory_fallback'),
    }),
    [t],
  );
  const items = useMemo<MemoryTreeItem[]>(
    () =>
      (indexData?.files ?? []).map((item) => ({
        ...item,
        path: scopedKey(scope, item.path),
        scope,
        memoryPath: item.path,
        kind: 'file',
        treePath: memoryTreePath(scope, item, labels),
        decoration: item.type
          ? { text: item.type.slice(0, 1).toUpperCase(), title: item.type }
          : null,
      })),
    [indexData?.files, labels, scope],
  );

  useEffect(() => {
    // Loading, failed or expired presentation data cannot invalidate a saved
    // selection. Only an available index may choose its known-file fallback.
    if (!indexData) return;
    if (!selectedKey || !items.some((item) => item.path === selectedKey)) {
      const defaultKey = scopedKey(scope, indexData.default_path);
      setSelectedKey(
        items.some(item => item.path === defaultKey) ? defaultKey : (items[0]?.path ?? null),
      );
    }
  }, [indexData, items, scope, selectedKey, setSelectedKey]);

  const selectedItem = items.find((item) => item.path === selectedKey) ?? null;
  const selectedPath = selectedItem?.memoryPath ?? null;
  const fileKey =
    scope === 'global'
      ? queryKeys.globalMemoryFile(runtimeUrl, selectedPath)
      : queryKeys.workspaceMemoryFile(
          runtimeUrl,
          workspaceId ?? null,
          selectedPath,
        );
  const fileOptions = spaceCachedQueryOptions({
    queryClient,
    scope: { accountId, spaceId: space.id, resource: ['memory', scope, workspaceId ?? null, 'file', selectedPath] },
    generation: space.generation,
    queryKey: fileKey,
    queryFn: async (signal) => {
      const url = await resolveUrl();
      signal.throwIfAborted();
      if (scope === 'global') return getGlobalMemoryFile(url, selectedPath!);
      if (!workspaceId)
        throw new Error('Workspace memory requires a workspace ID.');
      return getWorkspaceMemoryFile(url, workspaceId, selectedPath!);
    },
    enabled: Boolean(
      documentVisible && connected && selectedPath && (scope === 'global' || workspaceId),
    ),
  });
  const fileQuery = useSpaceCachedQuery({
    ...fileOptions,
    staleTime: 5_000,
    refetchInterval: documentVisible && connected && selectedPath ? 5_000 : false,
    refetchOnWindowFocus: false,
  });

  const refresh = useCallback(() => {
    if (!indexVisible || !connected || indexQuery.isFetching || fileQuery.isFetching) return;
    void queryClient.invalidateQueries({ queryKey: indexOptions.queryKey, exact: true });
    if (selectedPath) void queryClient.invalidateQueries({ queryKey: fileOptions.queryKey, exact: true });
  }, [indexVisible, connected, fileOptions.queryKey, indexOptions.queryKey, fileQuery.isFetching, indexQuery.isFetching, queryClient, selectedPath]);
  const refreshDisabled = !indexVisible || !connected || indexQuery.isFetching || fileQuery.isFetching;
  const memoryCount = Math.max(0, (indexData?.files.length ?? 1) - 1);
  const cacheMessage = !connected
    ? t(indexData ? 'memory_cache_saved' : 'memory_connect_to_load', { name: space.name })
    : indexQuery.isError || fileQuery.isError
      ? t(indexData ? 'memory_cache_failed' : 'memory_load_failed', { name: space.name })
      : indexQuery.isCachedData || fileQuery.isCachedData
        ? t('memory_cache_refreshing', { name: space.name }) : null;
  const notice = cacheMessage && <Alert role="status" className="shrink-0">
    <AlertDescription>{cacheMessage}</AlertDescription>
  </Alert>;

  const navigation = (
    <div className="flex h-full min-h-0 flex-col" data-memory-navigation>
      {docked && (
        <div className="secondary-sidebar-heading">
          <h3 className="min-w-0 flex-1 truncate">{title}</h3>
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={refresh}
            disabled={refreshDisabled}
            title={t('refresh_memory')}
            aria-label={t('refresh_memory')}
          >
            <RefreshCwIcon size="1em" />
          </Button>
        </div>
      )}
      {docked && notice}
      <div className="min-h-0 flex-1 overflow-hidden">
        {indexQuery.isLoading && items.length === 0 ? (
          <div className="flex flex-col gap-2 p-3">
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-4 w-32" />
          </div>
        ) : indexData ? (
          <TreeSurface
            items={items}
            emptyLabel={t('no_memory_entries')}
            initialExpansion="open"
            selectedPath={selectedKey}
            onSelect={(item) => setSelectedKey(item.path)}
            onActivate={(item) => {
              setSelectedKey(item.path);
              onNavigate?.();
            }}
          />
        ) : null}
      </div>
      {docked && indexData && (
        <div className="px-3 py-2 text-xs text-muted-foreground">
          {t('memory_count', { count: memoryCount })}
        </div>
      )}
    </div>
  );

  const content = (
    <div
      className={cn('flex h-full min-h-0 flex-col bg-background', className)}
    >
      <div className="workbench-content-header">
        {!docked && (
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => updateView(view => ({ ...view, treeCollapsed: !view.treeCollapsed }))}
            title={
              isTreeCollapsed ? t('show_memory_index') : t('hide_memory_index')
            }
            aria-label={
              isTreeCollapsed ? t('show_memory_index') : t('hide_memory_index')
            }
            aria-pressed={isTreeCollapsed}
          >
            {isTreeCollapsed ? <PanelLeftOpenIcon size="1em" /> : <PanelLeftCloseIcon size="1em" />}
          </Button>
        )}
        {!docked && (
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={refresh}
            disabled={refreshDisabled}
            title={t('refresh_memory')}
            aria-label={t('refresh_memory')}
          >
            <RefreshCwIcon size="1em" />
          </Button>
        )}
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          {docked ? (
            <span className="truncate text-xs text-muted-foreground">
              {selectedItem?.name || selectedPath || title}
            </span>
          ) : (
            <>
              <span className="shrink-0 text-sm font-medium">{title}</span>
              <span className="truncate text-xs text-muted-foreground">
                {description}
              </span>
            </>
          )}
        </div>
        {!docked && indexData && (
          <Badge variant="secondary">
            {t('memory_count', { count: memoryCount })}
          </Badge>
        )}
      </div>
      {!docked && notice}

      <div
        className={cn(
          'grid min-h-0 flex-1',
          docked || isTreeCollapsed
            ? 'grid-cols-[minmax(0,1fr)]'
            : 'grid-cols-[minmax(200px,32%)_minmax(0,1fr)]',
        )}
      >
        {!docked && !isTreeCollapsed && (
          <div className="min-h-0 border-r border-border/40">{navigation}</div>
        )}

        <MemoryFileView
          file={fileQuery.presentationData}
          isLoading={fileQuery.isFetching}
          error={fileQuery.error}
          selectedPath={selectedPath}
          scope={scope}
          knownPaths={knownPaths}
          onSelectPath={(path) => setSelectedKey(scopedKey(scope, path))}
        />
      </div>
    </div>
  );

  if (docked) {
    return <>{navigation}{contentTarget && createPortal(content, contentTarget)}</>;
  }
  return content;
}

function MemoryFileView({
  file,
  isLoading,
  error,
  selectedPath,
  scope,
  knownPaths,
  onSelectPath,
}: {
  file: WorkspaceMemoryFileResponse | undefined;
  isLoading: boolean;
  error: Error | null;
  selectedPath: string | null;
  scope: MemoryScope;
  knownPaths: ReadonlySet<string>;
  onSelectPath: (path: string) => void;
}) {
  const { t } = useTranslation('chat');
  const handleMarkdownClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest('a[href]');
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const candidate = localMemoryPathFromHref(
        anchor.getAttribute('href') ?? '',
      );
      if (!candidate?.endsWith('.md')) return;
      event.preventDefault();
      if (knownPaths.has(candidate)) onSelectPath(candidate);
    },
    [knownPaths, onSelectPath],
  );

  if (!selectedPath) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-xs text-muted-foreground">
        {t('select_memory_file')}
      </div>
    );
  }

  if (isLoading && !file) {
    return (
      <div className="flex flex-col gap-3 p-4">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-3/4" />
      </div>
    );
  }

  if (error && !file) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-xs text-destructive">
        {error.message || t('could_not_load_memory_file')}
      </div>
    );
  }

  if (!file) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-xs text-muted-foreground">
        {t('no_memory_file_selected')}
      </div>
    );
  }

  const metadata = file.metadata;
  const markdown =
    metadata.kind === 'index'
      ? normalizeMemoryMarkdownLinks(file.markdown, knownPaths)
      : file.markdown;
  const title = metadata.name || metadata.slug || file.path;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {metadata.kind === 'entry' && (
        <div className="flex shrink-0 items-start gap-2 border-b border-border/40 bg-card/40 px-3 py-2">
          <FileTextIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-sm font-medium">{title}</span>
              <Badge variant="secondary">
                {scope === 'global'
                  ? t('personal_memory')
                  : t('workspace_memory')}
              </Badge>
              {metadata.type && (
                <Badge variant="outline">{metadata.type}</Badge>
              )}
            </div>
            {metadata.description && (
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                {metadata.description}
              </p>
            )}
          </div>
        </div>
      )}
      <div
        className="min-h-0 flex-1 overflow-y-auto px-3 pb-10 pt-3 text-sm leading-relaxed"
        onClickCapture={handleMarkdownClick}
      >
        <MarkdownResponse className="[&_a]:font-medium [&_a]:text-primary [&_a]:underline [&_a]:decoration-primary/60 [&_a]:underline-offset-2 [&_a]:hover:decoration-primary">
          {markdown}
        </MarkdownResponse>
      </div>
    </div>
  );
}
