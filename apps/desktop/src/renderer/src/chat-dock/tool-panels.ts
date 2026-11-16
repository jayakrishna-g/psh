/**
 * Single source of truth for the per-pane mini-dock tool surfaces: the mapping
 * from a `PaneToolId` to its dockview panel id (which doubles as the registered
 * surface component id), plus the reverse lookups. Every module that needs a
 * tool's panel id, its component id, or wants to resolve a panel id back to a
 * tool (dock-actions, surface-command-listener, surface-component-registry,
 * ConversationMiniDock) derives from here so the tables never drift.
 */

import type { PaneToolId } from './conversation-pane-state-store';

export const TOOL_PANEL_IDS: Record<PaneToolId, string> = {
  terminal: 'tool-terminal',
  git: 'tool-git',
  browser: 'tool-browser',
  plan: 'tool-plan',
  artifacts: 'tool-artifacts',
  todo: 'tool-todos',
  memory: 'tool-memory',
  tasks: 'tool-tasks',
  subagent: 'tool-tasks',
  background: 'tool-tasks',
  monitor: 'tool-tasks',
  files: 'tool-files',
  mcpApp: 'tool-mcp-app',
};

// The empty `tool-files` panel accepts its first file in place. Additional
// files use deterministic ids while belonging to the same Files tool.
export const FILE_PANEL_COMPONENT_ID = 'tool-file';
export const FILE_PANEL_ID_PREFIX = `${FILE_PANEL_COMPONENT_ID}:`;
export const CONNECTION_LOG_PANEL_COMPONENT_ID = 'tool-connection-log';
export const CONNECTION_LOG_PANEL_ID_PREFIX = `${CONNECTION_LOG_PANEL_COMPONENT_ID}:`;
export const ATTACHMENT_PANEL_COMPONENT_ID = 'tool-attachment';
export const ATTACHMENT_PANEL_ID_PREFIX = `${ATTACHMENT_PANEL_COMPONENT_ID}:`;
// Chats shown as workbench tabs while the side panel is full screen: the
// pane's own conversation, and any other chat opened from the sidebar.
export const CHAT_TAB_COMPONENT_ID = 'tool-chat';
export const CHAT_TAB_PANEL_ID_PREFIX = `${CHAT_TAB_COMPONENT_ID}:`;
export const PANE_CHAT_TAB_ID = `${CHAT_TAB_PANEL_ID_PREFIX}pane`;
/** A new chat's draft in a full-screen workbench, one per workbench (dock-actions openNewChatTab). */
export const NEW_CHAT_TAB_ID = `${CHAT_TAB_PANEL_ID_PREFIX}new`;

export function normalizeFilePanelPath(path: string): string {
  const segments: string[] = [];
  for (const segment of path.trim().replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/');
}

export function filePanelIdForPath(path: string): string {
  return `${FILE_PANEL_ID_PREFIX}${encodeURIComponent(normalizeFilePanelPath(path))}`;
}

export function connectionLogPanelIdForHost(hostId: string): string {
  return `${CONNECTION_LOG_PANEL_ID_PREFIX}${encodeURIComponent(hostId)}`;
}

export function attachmentPanelIdForRef(chatId: string, refId: string): string {
  return `${ATTACHMENT_PANEL_ID_PREFIX}${encodeURIComponent(chatId)}:${encodeURIComponent(refId)}`;
}

export function draftAttachmentPanelIdForRef(draftId: string, refId: string): string {
  return `${ATTACHMENT_PANEL_ID_PREFIX}draft:${encodeURIComponent(draftId)}:${encodeURIComponent(refId)}`;
}

/** Panel id of another chat hosted as a workbench tab. */
export function hostedChatTabIdFor(workspaceId: string, chatId: string): string {
  return `${CHAT_TAB_PANEL_ID_PREFIX}${encodeURIComponent(workspaceId)}:${encodeURIComponent(chatId)}`;
}

export function isChatTabPanelId(panelId: string): boolean {
  return panelId.startsWith(CHAT_TAB_PANEL_ID_PREFIX);
}

// Tools that can have more than one panel (a fresh dockview id per instance,
// prefixed with the base id) rather than a single fixed panel per pane.
const PREFIXED_TOOLS: ReadonlySet<PaneToolId> = new Set(['terminal', 'browser', 'git']);

/** Component ids registered with the mini-dock (one per tool). */
export const MINI_DOCK_SURFACE_COMPONENT_IDS = [...new Set([
  ...Object.values(TOOL_PANEL_IDS),
  FILE_PANEL_COMPONENT_ID,
  CONNECTION_LOG_PANEL_COMPONENT_ID,
  ATTACHMENT_PANEL_COMPONENT_ID,
  CHAT_TAB_COMPONENT_ID,
])];

const TOOL_IDS = Object.keys(TOOL_PANEL_IDS) as PaneToolId[];

/** Resolve a dockview panel id back to its owning tool, or null. */
export function paneToolIdForPanelId(panelId: string): PaneToolId | null {
  if (['tool-background', 'tool-subagent', 'tool-monitor'].includes(panelId)) return 'tasks';
  if (panelId.startsWith(FILE_PANEL_ID_PREFIX)) return 'files';
  if (panelId.startsWith(CONNECTION_LOG_PANEL_ID_PREFIX)) return 'files';
  if (panelId.startsWith(ATTACHMENT_PANEL_ID_PREFIX)) return 'files';
  for (const tool of TOOL_IDS) {
    const base = TOOL_PANEL_IDS[tool];
    if (panelId === base) return tool;
    if (PREFIXED_TOOLS.has(tool) && panelId.startsWith(base)) return tool;
  }
  return null;
}

/** Resolve a dockview panel id to its registered surface component id, or null. */
export function surfaceComponentIdForPanelId(panelId: string): string | null {
  if (panelId.startsWith(FILE_PANEL_ID_PREFIX)) return FILE_PANEL_COMPONENT_ID;
  if (panelId.startsWith(CONNECTION_LOG_PANEL_ID_PREFIX)) return CONNECTION_LOG_PANEL_COMPONENT_ID;
  if (panelId.startsWith(ATTACHMENT_PANEL_ID_PREFIX)) return ATTACHMENT_PANEL_COMPONENT_ID;
  if (isChatTabPanelId(panelId)) return CHAT_TAB_COMPONENT_ID;
  const tool = paneToolIdForPanelId(panelId);
  return tool ? TOOL_PANEL_IDS[tool] : null;
}
