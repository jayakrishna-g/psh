import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { FileTreeIcons } from '@pierre/trees';
import type { IconType } from 'react-icons';
import {
  ChevronUpIcon,
  FolderPlusIcon,
  FoldersIcon,
  HardDriveIcon,
  HouseIcon,
  RefreshCwIcon,
  SearchIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import { Skeleton } from '@/ui/skeleton';
import { Switch } from '@/ui/switch';
import { usePromptDialog } from '@/ui/prompt-dialog';
import { cn } from '@/lib/utils';
import { messageFromElectronError } from '@/lib/localize-electron-error';
import { getElectronAPI } from '@/lib/rpc';
import type { FileSystemScope, WorkspaceFileEntry } from '@/lib/rpc';
import { folderListingQuery, folderScopeKey } from '../lib/folder-listing-query';
import { homeRelativePath } from '../lib/folder-path-input';
import { FolderPathField } from './FolderPathField';
import {
  TreeSurface,
  type TreeContextMenuEntry,
  type TreeSurfaceItem,
} from './TreeSurface';
import { settle } from '@/lib/settle';

export type ConnectionState = {
  status: 'idle' | 'connecting' | 'connected' | 'error';
  path?: string;
  error?: string;
};

type FolderTreeItem = TreeSurfaceItem & {
  entry: WorkspaceFileEntry;
};

type FolderTreePickerProps = {
  scope: FileSystemScope;
  initialPath?: string;
  onSelect: (path: string) => void;
  onStateChange?: (state: ConnectionState) => void;
  includeHidden?: boolean;
  selectLabel?: string;
  canCreateFolder?: boolean;
  /** Folders worth a shortcut beside Home and the top level, such as where the machine's projects live. */
  places?: readonly string[];
};

type FolderPlace = { key: string; path: string; label: string; title: string; icon: IconType };

const NO_PLACES: readonly string[] = [];

const FOLDER_PICKER_TREE_ICONS = {
  set: 'complete',
  colored: true,
  spriteSheet: `<svg data-icon-sprite aria-hidden="true" width="0" height="0">
  <symbol id="folder-picker-row-folder" viewBox="0 0 16 16">
    <path fill="currentColor" opacity=".22" d="M1.5 5.25A2.25 2.25 0 0 1 3.75 3h2.34c.5 0 .98.2 1.33.55l.95.95h3.88a2.25 2.25 0 0 1 2.25 2.25v4A2.25 2.25 0 0 1 12.25 13h-8.5a2.25 2.25 0 0 1-2.25-2.25z" />
    <path fill="currentColor" d="M3.75 4.25c-.69 0-1.25.56-1.25 1.25v5.25c0 .69.56 1.25 1.25 1.25h8.5c.69 0 1.25-.56 1.25-1.25v-4c0-.69-.56-1.25-1.25-1.25H8.16a.63.63 0 0 1-.44-.18l-1.18-1.07zm0-1.25h2.34c.5 0 .98.2 1.33.55l.95.95h3.88a2.25 2.25 0 0 1 2.25 2.25v4A2.25 2.25 0 0 1 12.25 13h-8.5a2.25 2.25 0 0 1-2.25-2.25V5.5A2.5 2.5 0 0 1 3.75 3" />
  </symbol>
</svg>`,
  remap: {
    'file-tree-icon-chevron': {
      name: 'folder-picker-row-folder',
      width: 16,
      height: 16,
      viewBox: '0 0 16 16',
    },
  },
} satisfies FileTreeIcons;

function pickerTreePath(entry: WorkspaceFileEntry): string {
  const base = entry.name || entry.path || '.';
  return entry.kind === 'directory' ? `${base}/` : base;
}

export function FolderTreePicker({
  scope,
  initialPath = '~',
  onSelect,
  onStateChange,
  includeHidden = false,
  selectLabel,
  canCreateFolder = false,
  places = NO_PLACES,
}: FolderTreePickerProps) {
  const { t } = useTranslation('workspace');
  const { t: tc } = useTranslation('common');
  const { t: te } = useTranslation('errors');
  const queryClient = useQueryClient();
  const { prompt, promptDialog } = usePromptDialog();
  const [requestedPath, setRequestedPath] = useState(initialPath);
  const [showHidden, setShowHidden] = useState(includeHidden);
  const [searchQuery, setSearchQuery] = useState('');
  const [createFolderError, setCreateFolderError] = useState<string | null>(null);
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  const [lastListedPath, setLastListedPath] = useState<string | null>(null);
  const scopeKeyValue = folderScopeKey(scope);
  const isRemotePicker = scope.kind === 'ssh-picker';

  useEffect(() => {
    setRequestedPath(initialPath);
  }, [initialPath, scopeKeyValue]);

  useEffect(() => {
    setShowHidden(includeHidden);
  }, [includeHidden]);

  const listing = folderListingQuery(scope, requestedPath, showHidden);
  const childrenQueryKey = listing.queryKey;
  const query = useQuery({ ...listing, retry: 1 });
  // Home, listed once, names places like ~/code and makes Home open at once.
  const home = useQuery({ ...folderListingQuery(scope, '~', false), retry: false });
  const homePath = home.data?.path ?? null;

  useEffect(() => {
    if (!onStateChange) return;
    if (!query.data && query.isFetching) {
      onStateChange({ status: 'connecting', path: requestedPath });
    } else if (!query.data && query.error) {
      const message = messageFromElectronError(query.error, te('cannot_access_path'), te);
      onStateChange({ status: 'error', error: message, path: requestedPath });
    } else if (query.data) {
      onStateChange({ status: 'connected', path: query.data.path });
    }
  }, [onStateChange, query.data, query.error, query.isFetching, requestedPath, te]);

  const data = query.data;
  const currentPath = data?.path ?? requestedPath;
  const isLoading = query.isPending;
  const isRefreshing = query.isFetching && !query.isPending;
  const error = query.error ? messageFromElectronError(query.error, te('cannot_access_path'), te) : null;

  useEffect(() => {
    if (data?.path) setLastListedPath(data.path);
  }, [data?.path]);

  const navigateTo = (path: string) => {
    setRequestedPath(path);
    setSearchQuery('');
  };

  const items = useMemo<FolderTreeItem[]>(() => {
    const needle = searchQuery.trim().toLowerCase();
    return (data?.entries ?? [])
      .filter((entry) => {
        if (!needle) return true;
        return entry.name.toLowerCase().includes(needle) || entry.path.toLowerCase().includes(needle);
      })
      .map((entry) => ({
        path: entry.path,
        treePath: pickerTreePath(entry),
        kind: entry.kind,
        disabled: entry.kind !== 'directory',
        entry,
      }));
  }, [data?.entries, searchQuery]);

  const placeList = useMemo<FolderPlace[]>(() => {
    const list: FolderPlace[] = [
      { key: 'home', path: '~', label: t('folder_place_home'), title: homePath ?? '~', icon: HouseIcon },
    ];
    if (isRemotePicker || currentPath.startsWith('/')) {
      list.push({ key: 'root', path: '/', label: '/', title: t('folder_place_root'), icon: HardDriveIcon });
    }
    for (const path of places) {
      if (path === '/' || path === '~' || path === homePath) continue;
      list.push({
        key: path,
        path,
        label: homeRelativePath(path, homePath),
        title: t('folder_place_projects', { path }),
        icon: FoldersIcon,
      });
    }
    return list;
  }, [currentPath, homePath, isRemotePicker, places, t]);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: childrenQueryKey });
  };

  const createFolder = async () => {
    const name = await prompt({
      title: t('new_folder_title'),
      description: t('new_folder_desc', { path: currentPath }),
      placeholder: t('folder_name'),
      confirmLabel: t('create'),
    });
    const trimmed = name?.trim();
    if (!trimmed) return;

    setCreateFolderError(null);
    setIsCreatingFolder(true);
    const settled = await settle(async () => {
      const result = await getElectronAPI().fsCreateFolder({
        scope,
        parentPath: currentPath,
        name: trimmed,
      });
      await queryClient.invalidateQueries({ queryKey: childrenQueryKey });
      navigateTo(result.entry.path);
    });
    if (!settled.ok) {
      const error = settled.error;
      setCreateFolderError(messageFromElectronError(error, te('failed_create_folder'), te));
    }
    setIsCreatingFolder(false);
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 flex-col gap-2 border-b border-border/40 px-3 py-2">
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            onClick={() => data?.parent && navigateTo(data.parent)}
            disabled={!data?.parent}
            title={t('go_up')}
          >
            <ChevronUpIcon className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            onClick={refresh}
            disabled={query.isFetching}
            title={t('refresh')}
          >
            <RefreshCwIcon className={cn('h-3.5 w-3.5', isRefreshing && 'animate-spin')} />
          </Button>
          <FolderPathField
            scope={scope}
            currentPath={currentPath}
            includeHidden={showHidden}
            onNavigate={navigateTo}
          />
          <div className="flex shrink-0 items-center gap-1.5">
            {canCreateFolder && (
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 px-2 text-xs"
                onClick={createFolder}
                disabled={isCreatingFolder}
              >
                <FolderPlusIcon className="h-3.5 w-3.5" />
                {t('new_folder')}
              </Button>
            )}
            {/* The folder on screen, once it has listed. */}
            <Button size="sm" className="h-7 shrink-0 text-xs" onClick={() => onSelect(currentPath)} disabled={!data}>
              {selectLabel ?? t('select_folder')}
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <div role="group" aria-label={t('folder_places')} className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
            {placeList.map((place) => {
              const Icon = place.icon;
              const here = place.path === currentPath || (place.path === '~' && currentPath === homePath);
              return (
                <button
                  key={place.key}
                  type="button"
                  title={place.title}
                  aria-current={here ? 'location' : undefined}
                  onClick={() => navigateTo(place.path)}
                  className={cn(
                    'inline-flex h-6 max-w-48 items-center gap-1 rounded-md px-1.5 text-xs transition-colors',
                    here ? 'bg-hover text-foreground' : 'text-muted-foreground hover:bg-hover hover:text-foreground',
                  )}
                >
                  <Icon aria-hidden className="size-3.5 shrink-0" />
                  <span className="min-w-0 truncate">{place.label}</span>
                </button>
              );
            })}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <div className="relative w-44">
              <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder={t('search_folders')}
                aria-label={t('search_folders')}
                className="h-7 px-7 text-xs shadow-none"
              />
            </div>
            <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
              {t('include_hidden')}
              <Switch checked={showHidden} onCheckedChange={setShowHidden} className="scale-75" />
            </label>
          </div>
        </div>
        {createFolderError && <p className="text-xs text-destructive">{createFolderError}</p>}
        {data?.truncated && <p className="text-xs text-warning">{t('truncated')}</p>}
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {isLoading && (
          <div className="space-y-1 p-3">
            {[1, 2, 3, 4].map((index) => <Skeleton key={index} className="h-8 w-full rounded" />)}
          </div>
        )}

        {!data && !isLoading && error && (
          <div className="flex flex-col items-center gap-3 p-4 text-center">
            <p className="text-xs text-destructive">{error}</p>
            {lastListedPath && lastListedPath !== requestedPath && (
              <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => navigateTo(lastListedPath)}>
                {tc('back')}
              </Button>
            )}
          </div>
        )}

        {!isLoading && data && (
          <TreeSurface
            key={`${scopeKeyValue}:${requestedPath}`}
            items={items}
            emptyLabel={searchQuery.trim() ? t('no_matching_folders') : t('empty_folder')}
            initialExpansion="open"
            icons={FOLDER_PICKER_TREE_ICONS}
            onSelect={(item) => {
              if (item.entry.kind === 'directory') navigateTo(item.entry.path);
            }}
            renderRowDecoration={(item) => item.entry.kind === 'file' ? { text: t('file'), title: t('file_title') } : null}
            renderContextMenu={({ item }) => {
              const entries: TreeContextMenuEntry[] = [];
              if (item.entry.kind === 'directory') {
                entries.push({
                  type: 'item',
                  id: 'open-folder',
                  label: t('open_folder'),
                  onSelect: () => navigateTo(item.entry.path),
                });
              }
              entries.push({
                type: 'item',
                id: 'copy-path',
                label: t('copy_path'),
                onSelect: () => void navigator.clipboard?.writeText(item.entry.path),
              });
              return entries;
            }}
          />
        )}
      </div>
      {promptDialog}
    </div>
  );
}
