import type { DockviewApi } from 'dockview';

/** Live UI instances only. Runtime data and persisted layouts are not owned here. */
type RootDock = { api: DockviewApi; workspaceIds: readonly string[]; visible: boolean };
const docks = new Map<DockviewApi, RootDock>();

export function registerRootDock(api: DockviewApi): () => void {
  const entry: RootDock = { api, workspaceIds: [], visible: false };
  docks.set(api, entry);
  return () => { if (docks.get(api) === entry) docks.delete(api); };
}

export function updateRootDock(api: DockviewApi, workspaceIds: readonly string[], visible: boolean): void {
  const entry = docks.get(api);
  if (!entry) return;
  // A newly selected root takes focus atomically, regardless of effect order.
  if (visible) for (const dock of docks.values()) dock.visible = false;
  Object.assign(entry, { workspaceIds, visible });
}

export function getRootDocks(): RootDock[] { return [...docks.values()]; }

export function getActiveRootDock(): DockviewApi | null {
  return getRootDocks().find(dock => dock.visible)?.api ?? null;
}

export function getRootDockForPane(paneId: string): RootDock | undefined {
  return getRootDocks().find(dock => dock.api.getPanel(paneId));
}

export function acceptsWorkspace(api: DockviewApi, workspaceId: string): boolean {
  return docks.get(api)?.workspaceIds.includes(workspaceId) ?? false;
}
