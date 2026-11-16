const GOLDEN_RATIO = (1 + Math.sqrt(5)) / 2;

/**
 * The side panel's share of a chat pane until the user resizes it: the golden
 * section turned round, so the tools take 61.8% and the conversation 38.2%.
 * The panel is where the work shows (diffs, files, a browser, a terminal),
 * and it is open only when wanted. At a 1440px window (a 1192px pane beside
 * the sidebar) that leaves the chat about 455px, and the details card steps
 * aside while the panel is open.
 */
export const DEFAULT_SIDE_PANEL_SHARE = 1 / GOLDEN_RATIO;

const MIN_SIDE_PANEL_SHARE = 0.25;
const MAX_SIDE_PANEL_SHARE = 0.8;

/** A chat's side panel share: the one it last had, within bounds, else the golden default. */
export function sidePanelShare(stored: number | undefined): number {
  return Math.min(MAX_SIDE_PANEL_SHARE, Math.max(MIN_SIDE_PANEL_SHARE, stored ?? DEFAULT_SIDE_PANEL_SHARE));
}
