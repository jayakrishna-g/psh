import type { DockviewApi, SerializedDockview } from 'dockview';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function panelComponent(panel: unknown): string | null {
  if (!isRecord(panel)) return null;
  const component = panel.contentComponent ?? panel.component;
  return typeof component === 'string' ? component : null;
}

export function hasPanelComponent(panel: unknown, component: string): boolean {
  const actual = panelComponent(panel);
  return actual == null || actual === component;
}

/**
 * Dockview can deserialize empty groups if they were persisted in the grid.
 * Those groups render as a blank side panel with only header actions. Remove
 * them before saving or after restoring so the visible layout always contains
 * real panels.
 */
export function removeEmptyDockGroups(api: DockviewApi): void {
  for (const group of [...api.groups]) {
    if (group.panels.length === 0) {
      api.removeGroup(group);
    }
  }
}

type PanelPredicate = (panelId: string, panel: unknown) => boolean;

/** Replace the former three task views with one tab, preserving its selected task. */
export function normalizeTaskPanels(layout: SerializedDockview | null | undefined, title: string): SerializedDockview | null | undefined {
  if (!layout) return layout;
  if (!isRecord(layout) || !isRecord(layout.panels) || !isRecord(layout.grid)) return null;
  const taskIds = new Set(['tool-tasks', 'tool-background', 'tool-subagent', 'tool-monitor']);
  const present = Object.keys(layout.panels).filter(id => taskIds.has(id) && isRecord(layout.panels[id]));
  if (!present.length) return layout;
  let preferred: string | undefined;
  const findActiveGroup = (data: unknown): void => {
    if (isRecord(data) && data.id === layout.activeGroup
      && typeof data.activeView === 'string' && present.includes(data.activeView)) preferred = data.activeView;
  };
  const findActive = (node: unknown): void => {
    if (!isRecord(node)) return;
    if (node.type === 'branch' && Array.isArray(node.data)) node.data.forEach(findActive);
    if (node.type === 'leaf') findActiveGroup(node.data);
  };
  findActive(layout.grid.root);
  for (const groups of [layout.floatingGroups, layout.popoutGroups]) {
    if (Array.isArray(groups)) groups.forEach(group => { if (isRecord(group)) findActiveGroup(group.data); });
  }
  const selected = preferred ?? (present.includes('tool-tasks') ? 'tool-tasks' : present[0]);
  const panel = layout.panels[selected];
  const params = isRecord(panel.params) ? panel.params : {};
  const panels = Object.fromEntries(Object.entries(layout.panels).filter(([id]) => !taskIds.has(id)));
  panels['tool-tasks'] = { ...panel, id: 'tool-tasks', contentComponent: 'tool-tasks', title,
    params: { ...params, taskId: params.taskId ?? params.backgroundShellId ?? params.subagentTaskId,
      backgroundShellId: undefined, subagentTaskId: undefined } };
  const mapped = (id: string) => id === selected ? 'tool-tasks' : taskIds.has(id) ? null : id;
  const rewriteGroup = (data: unknown): unknown => {
    if (!isRecord(data) || !Array.isArray(data.views)) return data;
    const views = data.views.map(id => typeof id === 'string' ? mapped(id) : null).filter(Boolean);
    const active = typeof data.activeView === 'string' ? mapped(data.activeView) : null;
    return { ...data, views, activeView: active && views.includes(active) ? active : views[0] };
  };
  const rewrite = (node: unknown): unknown => {
    if (!isRecord(node)) return node;
    if (node.type === 'branch' && Array.isArray(node.data)) return { ...node, data: node.data.map(rewrite) };
    return node.type === 'leaf' ? { ...node, data: rewriteGroup(node.data) } : node;
  };
  const rewriteDetached = (groups: unknown): unknown => Array.isArray(groups)
    ? groups.map(group => isRecord(group) ? { ...group, data: rewriteGroup(group.data) } : group)
    : groups;
  return { ...layout, panels, grid: { ...layout.grid, root: rewrite(layout.grid.root) as SerializedDockview['grid']['root'] },
    floatingGroups: rewriteDetached(layout.floatingGroups) as SerializedDockview['floatingGroups'],
    popoutGroups: rewriteDetached(layout.popoutGroups) as SerializedDockview['popoutGroups'],
  };
}

function sanitizeGroupData(
  data: unknown,
  panels: Record<string, unknown>,
  isPanelAllowed: PanelPredicate,
  retainedPanelIds: Set<string>,
): Record<string, unknown> | null {
  if (!isRecord(data) || !Array.isArray(data.views)) return null;

  const views = data.views.filter((view): view is string => {
    if (typeof view !== 'string') return false;
    if (!(view in panels)) return false;
    return isPanelAllowed(view, panels[view]);
  });
  if (views.length === 0) return null;

  for (const view of views) retainedPanelIds.add(view);
  const activeView = typeof data.activeView === 'string' && views.includes(data.activeView)
    ? data.activeView
    : views[0];

  return { ...data, views, activeView };
}

function sanitizeNode(
  node: unknown,
  panels: Record<string, unknown>,
  isPanelAllowed: PanelPredicate,
  retainedPanelIds: Set<string>,
): Record<string, unknown> | null {
  if (!isRecord(node)) return null;

  if (node.type === 'leaf') {
    const data = sanitizeGroupData(node.data, panels, isPanelAllowed, retainedPanelIds);
    return data ? { ...node, data } : null;
  }

  if (node.type === 'branch') {
    const children = Array.isArray(node.data)
      ? node.data
        .map((child) => sanitizeNode(child, panels, isPanelAllowed, retainedPanelIds))
        .filter((child): child is Record<string, unknown> => child !== null)
      : [];
    return children.length > 0 ? { ...node, data: children } : null;
  }

  return null;
}

function sanitizeDetachedGroups(
  groups: unknown,
  panels: Record<string, unknown>,
  isPanelAllowed: PanelPredicate,
  retainedPanelIds: Set<string>,
): unknown[] | undefined {
  if (!Array.isArray(groups)) return undefined;
  const sanitized = groups.flatMap((group) => {
    if (!isRecord(group)) return [];
    const data = sanitizeGroupData(group.data, panels, isPanelAllowed, retainedPanelIds);
    return data ? [{ ...group, data }] : [];
  });
  return sanitized.length > 0 ? sanitized : undefined;
}

/** Re-point a serialized panel's `params.paneId` at the pane it is restored into. */
function withPaneId(panel: unknown, paneId: string): unknown {
  if (!isRecord(panel)) return panel;
  const params = isRecord(panel.params) ? panel.params : {};
  return { ...panel, params: { ...params, paneId } };
}

export function sanitizeDockviewLayout(
  layout: SerializedDockview | null | undefined,
  isPanelAllowed: PanelPredicate,
  /**
   * Pane the layout is being restored into. Dockview serializes panel params,
   * and a mini-dock layout is persisted per chat — so a chat reopened in a
   * different pane restores panels still carrying the pane id they were saved
   * under. Surfaces keyed by pane (the browser's native view id is
   * `paneId::panelId`) would then mount against the stale pane and re-key once
   * params catch up, stranding whatever the first key created. Rewriting the
   * pane id here means panels are created correct rather than corrected.
   */
  paneId?: string,
): SerializedDockview | null {
  if (!isRecord(layout) || !isRecord(layout.grid) || !isRecord(layout.panels)) {
    return null;
  }

  const panels = layout.panels as Record<string, unknown>;
  const retainedPanelIds = new Set<string>();
  const root = sanitizeNode(layout.grid.root, panels, isPanelAllowed, retainedPanelIds);
  if (!root || root.type !== 'branch') return null;

  const floatingGroups = sanitizeDetachedGroups(
    (layout as { floatingGroups?: unknown }).floatingGroups,
    panels,
    isPanelAllowed,
    retainedPanelIds,
  );
  const popoutGroups = sanitizeDetachedGroups(
    (layout as { popoutGroups?: unknown }).popoutGroups,
    panels,
    isPanelAllowed,
    retainedPanelIds,
  );

  const nextPanels: Record<string, unknown> = {};
  for (const panelId of retainedPanelIds) {
    nextPanels[panelId] = paneId === undefined
      ? panels[panelId]
      : withPaneId(panels[panelId], paneId);
  }

  const groupIds = new Set<string>();
  const collectGroups = (node: Record<string, unknown>): void => {
    if (node.type === 'leaf' && isRecord(node.data) && typeof node.data.id === 'string') groupIds.add(node.data.id);
    if (node.type === 'branch' && Array.isArray(node.data)) {
      node.data.filter(isRecord).forEach(collectGroups);
    }
  };
  collectGroups(root);
  for (const group of [...(floatingGroups ?? []), ...(popoutGroups ?? [])]) {
    if (isRecord(group) && isRecord(group.data) && typeof group.data.id === 'string') groupIds.add(group.data.id);
  }
  const activeGroup = typeof layout.activeGroup === 'string' && groupIds.has(layout.activeGroup)
    ? layout.activeGroup
    : groupIds.values().next().value;

  return {
    ...layout,
    grid: { ...layout.grid, root: root as unknown as SerializedDockview['grid']['root'] },
    panels: nextPanels as SerializedDockview['panels'],
    activeGroup,
    floatingGroups: floatingGroups as SerializedDockview['floatingGroups'],
    popoutGroups: popoutGroups as SerializedDockview['popoutGroups'],
  };
}
