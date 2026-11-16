import React, { useEffect, useMemo, useRef } from 'react';
import { FileTree, useFileTreeSelection } from '@pierre/trees/react';
import type {
  ContextMenuItem as FileTreeContextMenuItem,
  ContextMenuOpenContext as FileTreeContextMenuOpenContext,
  FileTreeIcons,
  FileTreeInitialExpansion,
  FileTreeRowDecoration,
  GitStatus,
  GitStatusEntry,
} from '@pierre/trees';
import { AnchoredActionMenu, type ActionMenuEntry } from '@/ui/action-menu';
import { useTranslation } from 'react-i18next';
import { WORKSPACE_FILE_DRAG_TYPE } from '../lib/file-drag';
import { changedTreeDirectories } from '../lib/changed-tree-directories';
import { subscribeToDirectoryExpansions } from '../lib/lazy-tree-expansion';
import { useFileTreeModel } from '../hooks/use-file-tree-model';

export type TreeSurfaceItem = {
  path: string;
  treePath?: string;
  kind?: 'file' | 'directory';
  status?: GitStatus;
  decoration?: FileTreeRowDecoration | null;
  disabled?: boolean;
};

export type TreeSurfaceContext<TItem extends TreeSurfaceItem> = {
  item: TItem;
  treeItem: FileTreeContextMenuItem;
};

export type TreeContextMenuEntry = ActionMenuEntry;

type TreeSurfaceProps<TItem extends TreeSurfaceItem> = {
  items: TItem[];
  emptyLabel?: string;
  initialExpansion?: FileTreeInitialExpansion;
  className?: string;
  selectedPath?: string | null;
  onSelect?: (item: TItem) => void;
  /** Explicit click or Enter/Space, including activation of an already selected row. */
  onActivate?: (item: TItem) => void;
  onExpandDirectory?: (item: TItem) => void;
  renderContextMenu?: (context: TreeSurfaceContext<TItem>) => TreeContextMenuEntry[];
  renderRowDecoration?: (item: TItem) => FileTreeRowDecoration | null;
  gitStatus?: GitStatusEntry[];
  icons?: FileTreeIcons;
  dragWorkspaceId?: string;
};

export const TREE_SURFACE_STYLE: React.CSSProperties = {
  '--trees-bg-override': 'var(--background)',
  '--trees-bg-muted-override': 'var(--muted)',
  '--trees-fg-override': 'var(--foreground)',
  '--trees-fg-muted-override': 'var(--muted-foreground)',
  '--trees-git-ignored-color-override': 'var(--muted-foreground)',
  '--trees-accent-override': 'var(--accent)',
  '--trees-border-color-override': 'var(--border)',
  '--trees-input-bg-override': 'var(--background)',
  '--trees-search-bg-override': 'var(--background)',
  '--trees-selected-bg-override': 'var(--accent)',
  '--trees-selected-fg-override': 'var(--accent-foreground)',
  '--trees-scrollbar-thumb-override': 'color-mix(in srgb, var(--foreground) 22%, var(--background))',
  '--truncate-marker-background-color': 'var(--background)',
  '--truncate-fade-marker-color': 'var(--background)',
  '--trees-padding-inline-override': '4px',
  '--trees-density-override': '0.92',
  height: '100%',
} as React.CSSProperties;

function trimTrailingSlash(value: string): string {
  return value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
}

export function normalizeTreePath(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  return normalized || '.';
}

export function treePathForItem(item: TreeSurfaceItem): string {
  const base = normalizeTreePath(item.treePath ?? item.path);
  if (item.kind === 'directory' && !base.endsWith('/')) return `${base}/`;
  return base;
}

/**
 * Collapse items that would resolve to the same tree path so @pierre/trees
 * never receives duplicates. Rebase/merge states can occasionally surface the
 * same file through more than one status entry, which otherwise crashes the
 * file-tree model with "Duplicate path".
 */
function dedupeItemsByTreePath<TItem extends TreeSurfaceItem>(items: readonly TItem[]): TItem[] {
  const seen = new Set<string>();
  const out: TItem[] = [];
  for (const item of items) {
    const key = trimTrailingSlash(treePathForItem(item));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function TreeSurface<TItem extends TreeSurfaceItem>({
  items,
  emptyLabel = 'No files',
  initialExpansion = 'closed',
  className,
  selectedPath,
  onSelect,
  onActivate,
  onExpandDirectory,
  renderContextMenu,
  renderRowDecoration,
  gitStatus,
  icons,
  dragWorkspaceId,
}: TreeSurfaceProps<TItem>) {
  const uniqueItems = useMemo(() => dedupeItemsByTreePath(items), [items]);
  const paths = useMemo(() => uniqueItems.map(treePathForItem), [uniqueItems]);
  const directoryPaths = useMemo(
    () => uniqueItems
      .filter((item) => item.kind === 'directory')
      .map(treePathForItem),
    [uniqueItems],
  );
  const itemByTreePath = useMemo(() => {
    const map = new Map<string, TItem>();
    for (const item of uniqueItems) {
      const treePath = treePathForItem(item);
      map.set(treePath, item);
      map.set(trimTrailingSlash(treePath), item);
    }
    return map;
  }, [uniqueItems]);
  const itemByLogicalPath = useMemo(() => {
    const map = new Map<string, TItem>();
    for (const item of uniqueItems) {
      const logicalPath = normalizeTreePath(item.path);
      map.set(logicalPath, item);
      map.set(trimTrailingSlash(logicalPath), item);
    }
    return map;
  }, [uniqueItems]);

  const statusEntries = useMemo<GitStatusEntry[] | undefined>(() => {
    if (gitStatus) return gitStatus;
    const entries = uniqueItems
      .filter((item): item is TItem & { status: GitStatus } => Boolean(item.status))
      .map((item) => ({ path: treePathForItem(item), status: item.status }));
    return entries.length > 0 ? entries : undefined;
  }, [gitStatus, uniqueItems]);

  const { t } = useTranslation('chat');
  const changedDirectories = useMemo(() => changedTreeDirectories(statusEntries ?? []), [statusEntries]);
  // The library retains this callback from construction. Read current row data
  // so lazy-loaded paths and refreshed Git statuses update their decorations.
  const decorationRef = useRef({ itemByTreePath, renderRowDecoration, changedDirectories, t });
  decorationRef.current = { itemByTreePath, renderRowDecoration, changedDirectories, t };

  const dragItemsRef = useRef(itemByTreePath);
  dragItemsRef.current = itemByTreePath;

  const { model } = useFileTreeModel({
    paths,
    itemHeight: 24,
    dragAndDrop: dragWorkspaceId ? {
      canDrag: (paths) => paths.every((path) => {
        const item = dragItemsRef.current.get(path);
        return item && item.kind !== 'directory' && !item.disabled;
      }),
      // Dragging opens editors; the tree must never perform model-only moves.
      canDrop: () => false,
    } : false,
    initialExpansion,
    flattenEmptyDirectories: false,
    // The workbench intentionally exposes one shared breadcrumb/action header.
    // Keep this right-hand surface tree-only instead of adding a second header
    // row through the library's built-in search UI.
    search: false,
    // Pierre's built-in folder dots include ignored descendants. Folder dots
    // below are derived only from actual changes; native file status remains.
    unsafeCSS: `[data-item-type="folder"] > [data-item-section="git"] { display: none; }
      [data-item-type="folder"] [data-item-section="decoration"] svg[data-icon-name="file-tree-icon-dot"] {
        width: 6px; height: 6px; fill: var(--trees-status-modified);
      }`,
    icons,
    composition: {
      contextMenu: {
        enabled: Boolean(renderContextMenu),
        triggerMode: 'both',
      },
    },
    renderRowDecoration: ({ item }) => {
      const current = decorationRef.current;
      if (current.changedDirectories.has(item.path)) {
        return { icon: 'file-tree-icon-dot', title: current.t('folder_git_changes') };
      }
      const data = current.itemByTreePath.get(item.path) ?? current.itemByTreePath.get(trimTrailingSlash(item.path));
      if (!data) return null;
      return current.renderRowDecoration?.(data) ?? data.decoration ?? null;
    },
  });

  const previousDirectoryPathsRef = useRef<readonly string[]>([]);
  useEffect(() => {
    const previousDirectoryPaths = previousDirectoryPathsRef.current;
    const initialExpandedPaths = previousDirectoryPaths.filter((path) => {
      const item = model.getItem(path);
      return item && 'isExpanded' in item ? item.isExpanded() : false;
    });
    model.resetPaths(
      paths,
      previousDirectoryPaths.length > 0 ? { initialExpandedPaths } : undefined,
    );
    previousDirectoryPathsRef.current = directoryPaths;
  }, [directoryPaths, model, paths]);

  useEffect(() => {
    if (!onExpandDirectory || directoryPaths.length === 0) return undefined;
    return subscribeToDirectoryExpansions(model, directoryPaths, (path) => {
      const item = itemByTreePath.get(path) ?? itemByTreePath.get(trimTrailingSlash(path));
      if (item) onExpandDirectory(item);
    });
  }, [directoryPaths, itemByTreePath, model, onExpandDirectory]);


  useEffect(() => {
    model.setGitStatus(statusEntries);
  }, [model, statusEntries]);

  useEffect(() => {
    model.setIcons(icons);
  }, [icons, model]);

  useEffect(() => {
    if (!selectedPath) return;
    const normalized = normalizeTreePath(selectedPath);
    const item = (
      itemByLogicalPath.get(normalized)
      ?? itemByLogicalPath.get(trimTrailingSlash(normalized))
      ?? itemByTreePath.get(normalized)
      ?? itemByTreePath.get(trimTrailingSlash(normalized))
    );
    if (!item) return;
    const treePath = treePathForItem(item);
    const target = model.getItem(treePath);
    if (!target) return;
    const selectedPaths = model.getSelectedPaths();
    const isSelected = selectedPaths.includes(treePath);
    for (const currentPath of selectedPaths) {
      if (currentPath !== treePath) model.getItem(currentPath)?.deselect();
    }
    if (!isSelected) target.select();
    target.focus();
  }, [itemByLogicalPath, itemByTreePath, model, selectedPath]);

  const selectedPaths = useFileTreeSelection(model);
  const lastNotifiedRef = useRef<string | null>(null);
  useEffect(() => {
    const selectedPath = selectedPaths[0] ?? null;
    if (!selectedPath) {
      lastNotifiedRef.current = null;
      return;
    }
    if (selectedPath === lastNotifiedRef.current) return;
    lastNotifiedRef.current = selectedPath;
    const item = itemByTreePath.get(selectedPath) ?? itemByTreePath.get(trimTrailingSlash(selectedPath));
    if (item && !item.disabled) onSelect?.(item);
  }, [itemByTreePath, onSelect, selectedPaths]);

  const fileTreeContextMenu = renderContextMenu
    ? (treeItem: FileTreeContextMenuItem, menu: FileTreeContextMenuOpenContext) => {
        const item = itemByTreePath.get(treeItem.path)
          ?? itemByTreePath.get(trimTrailingSlash(treeItem.path));
        if (!item) return null;
        return (
          <AnchoredActionMenu
            anchorRect={menu.anchorRect}
            entries={renderContextMenu({ item, treeItem })}
            onClose={menu.close}
          />
        );
      }
    : undefined;

  if (uniqueItems.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center p-6 text-center">
        <p className="text-xs text-muted-foreground">{emptyLabel}</p>
      </div>
    );
  }

  const itemForActivation = (event: Event) => {
    const row = event.composedPath().find((node): node is HTMLElement => (
      node instanceof HTMLElement && node.hasAttribute('data-item-path')
    ));
    const item = row && itemByTreePath.get(row.dataset.itemPath ?? '');
    return item && item.kind !== 'directory' && !item.disabled ? item : undefined;
  };

  return (
    <div
      className={['h-full w-full overflow-hidden bg-background', className].filter(Boolean).join(' ')}
      onClick={onActivate ? (event) => {
        const item = itemForActivation(event.nativeEvent);
        if (item) onActivate(item);
      } : undefined}
      onKeyDown={onActivate ? (event) => {
        if (event.repeat || (event.key !== 'Enter' && event.key !== ' ')) return;
        const item = itemForActivation(event.nativeEvent);
        if (item) {
          event.preventDefault();
          onActivate(item);
        }
      } : undefined}
      onDragStart={(event) => {
        if (!dragWorkspaceId || event.defaultPrevented) return;
        const row = event.nativeEvent.composedPath().find((node): node is HTMLElement => (
          node instanceof HTMLElement && node.hasAttribute('data-item-path')
        ));
        const item = row && itemByTreePath.get(row.dataset.itemPath ?? '');
        if (!item || item.kind === 'directory' || item.disabled) return;
        event.dataTransfer.setData(WORKSPACE_FILE_DRAG_TYPE, JSON.stringify({
          workspaceId: dragWorkspaceId,
          paths: [item.path],
        }));
        // Do not leave a plain-text payload for Monaco to insert into a file.
        event.dataTransfer.clearData('text/plain');
        event.dataTransfer.effectAllowed = 'copy';
      }}
    >
      <FileTree
        model={model}
        style={TREE_SURFACE_STYLE}
        renderContextMenu={fileTreeContextMenu}
      />
    </div>
  );
}
