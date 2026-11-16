export const NAVIGATION_TOOLS = ['memory'] as const;
export type NavigationTool = (typeof NAVIGATION_TOOLS)[number];
export function isNavigationTool(value: unknown): value is NavigationTool {
  return NAVIGATION_TOOLS.some((tool) => tool === value);
}

export const SECONDARY_SIDEBAR_VIEWS = [
  'explorer',
  'search',
  'git',
  'memory',
  'shells',
] as const;
export type SecondarySidebarView = (typeof SECONDARY_SIDEBAR_VIEWS)[number];

/** Older layouts mounted task lists in the sidebar. Fall back to Explorer. */
export function normalizeSecondarySidebarView(
  value: unknown,
): SecondarySidebarView {
  return SECONDARY_SIDEBAR_VIEWS.find((view) => view === value) ?? 'explorer';
}

/** Tools whose selection has a contextual secondary navigator. */
export function secondaryViewForTool(
  tool: unknown,
): SecondarySidebarView | undefined {
  if (isNavigationTool(tool)) return tool;
  if (tool === 'background' || tool === 'terminal') return 'shells';
  return undefined;
}

/** The view the navigator column shows, or none while it is put away. */
export function secondarySidebarViewFor({
  open,
  selected,
}: {
  open: boolean;
  selected: SecondarySidebarView;
}): SecondarySidebarView | null {
  return open ? selected : null;
}

/**
 * What a click on an activity-bar icon does, as VS Code's activity bar: the
 * active view's icon puts the column away; any other icon shows that view.
 */
export function activityBarClick(
  shown: SecondarySidebarView | null,
  clicked: SecondarySidebarView,
): { open: false } | { open: true; view: SecondarySidebarView } {
  return shown === clicked ? { open: false } : { open: true, view: clicked };
}
