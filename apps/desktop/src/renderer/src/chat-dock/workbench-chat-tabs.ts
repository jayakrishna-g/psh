/**
 * Chat tabs of a full-screen workbench.
 *
 * Full screen belongs to a workspace. Expanding a conversation's side panel
 * to full screen covers the chat, so that workspace's chats move into the
 * workbench's own tab strip: the pane's conversation gets a tab next to
 * Files / Terminal / Browser, and every other chat of the same workspace
 * opened from the sidebar opens as another tab. Chats from other workspaces
 * open regularly — the pane moves to them, and the workspace left behind
 * keeps its full screen and its tabs (the chat it was showing becomes one of
 * them) until the reader returns to any of its chats. Leaving full screen
 * hands the conversation back to the left and puts the tabs away; they come
 * back the next time that workspace goes full screen, until closed.
 *
 * This module is the record behind that: which workspaces are full screen,
 * which of their chats are open as tabs, which panes are showing a
 * full-screen workbench right now, and which chat tab each is on. Tab panels
 * themselves live in the pane's mini-dock dockview; `mountChatTabs` /
 * `unmountChatTabs` reconcile the two.
 */

import type { DockviewApi } from 'dockview';
import {
  CHAT_TAB_COMPONENT_ID,
  PANE_CHAT_TAB_ID,
  hostedChatTabIdFor,
  isChatTabPanelId,
} from './tool-panels';

export type HostedChat = { workspaceId: string; chatId: string };

/** Workspaces the reader has put in full screen (renderer session memory). */
const fullScreenWorkspaces = new Set<string>();
/** Per workspace: its chats open as tabs besides the pane's own, in open order. */
const tabsByWorkspace = new Map<string, string[]>();
/** Panes showing a full-screen workbench right now, with the chat they are bound to. */
const mountedPanes = new Map<string, HostedChat>();
/** Per pane: the other chat whose tab the reader is on (absent: the pane's own). */
const focusedByPane = new Map<string, HostedChat>();
const focusListeners = new Set<(paneId: string) => void>();
/** Panes whose chat tabs are being put away, so removals aren't user closes. */
const unmounting = new Set<string>();

export function sameChat(a: HostedChat | null | undefined, b: HostedChat | null | undefined): boolean {
  return Boolean(a && b && a.workspaceId === b.workspaceId && a.chatId === b.chatId);
}

function notifyFocus(paneId: string): void {
  for (const listener of focusListeners) listener(paneId);
}

/** Called with a pane id whenever the chat its workbench focuses may have changed. */
export function onWorkbenchFocusedChatChange(listener: (paneId: string) => void): () => void {
  focusListeners.add(listener);
  return () => {
    focusListeners.delete(listener);
  };
}

// ── Workspaces ───────────────────────────────────────────────────────────────

export function isWorkspaceFullScreen(workspaceId: string): boolean {
  return fullScreenWorkspaces.has(workspaceId);
}

export function setWorkspaceFullScreen(workspaceId: string, fullScreen: boolean): void {
  if (fullScreen) fullScreenWorkspaces.add(workspaceId);
  else fullScreenWorkspaces.delete(workspaceId);
}

/** A removed workspace takes its full screen and tabs with it. */
export function forgetWorkspaceChatTabs(workspaceId: string): void {
  fullScreenWorkspaces.delete(workspaceId);
  tabsByWorkspace.delete(workspaceId);
}

export function hostedChatsForWorkspace(workspaceId: string): readonly string[] {
  return tabsByWorkspace.get(workspaceId) ?? [];
}

export function addHostedChat(chat: HostedChat): void {
  const tabs = tabsByWorkspace.get(chat.workspaceId) ?? [];
  if (tabs.includes(chat.chatId)) return;
  tabsByWorkspace.set(chat.workspaceId, [...tabs, chat.chatId]);
}

export function removeHostedChat(chat: HostedChat): void {
  const tabs = tabsByWorkspace.get(chat.workspaceId);
  if (tabs?.includes(chat.chatId)) {
    tabsByWorkspace.set(chat.workspaceId, tabs.filter((chatId) => chatId !== chat.chatId));
  }
  for (const [paneId, focused] of focusedByPane) {
    if (!sameChat(focused, chat)) continue;
    focusedByPane.delete(paneId);
    notifyFocus(paneId);
  }
}

/** Drops matching tabs everywhere, e.g. after a delete; returns what was dropped. */
export function removeHostedChatsWhere(shouldRemove: (chat: HostedChat) => boolean): HostedChat[] {
  const removed: HostedChat[] = [];
  for (const [workspaceId, chatIds] of tabsByWorkspace) {
    for (const chatId of chatIds) {
      const chat = { workspaceId, chatId };
      if (shouldRemove(chat)) removed.push(chat);
    }
  }
  removed.forEach(removeHostedChat);
  return removed;
}

// ── Panes ────────────────────────────────────────────────────────────────────

/** True while the pane shows a full-screen workbench. */
export function isWorkbenchFullScreen(paneId: string): boolean {
  return mountedPanes.has(paneId);
}

/** The chat a full-screen pane is bound to, or null when it isn't full screen. */
export function workbenchPaneChat(paneId: string): HostedChat | null {
  return mountedPanes.get(paneId) ?? null;
}

/** A pane's workbench went full screen (bound to `paneChat`) or left it (null). */
export function setWorkbenchMounted(paneId: string, paneChat: HostedChat | null): void {
  const current = mountedPanes.get(paneId) ?? null;
  if (sameChat(current, paneChat) || (!current && !paneChat)) return;
  if (paneChat) {
    mountedPanes.set(paneId, { workspaceId: paneChat.workspaceId, chatId: paneChat.chatId });
  } else {
    mountedPanes.delete(paneId);
  }
  // A new binding (or none) starts on the pane's own chat.
  focusedByPane.delete(paneId);
  notifyFocus(paneId);
}

/**
 * The pane is leaving its full-screen workspace for a chat elsewhere: the
 * chat it showed stays one of that workspace's tabs for when it returns.
 */
export function rememberPaneChatAsTab(paneId: string): void {
  const paneChat = mountedPanes.get(paneId);
  if (paneChat) addHostedChat(paneChat);
}

export function forgetPaneChatTabs(paneId: string): void {
  const wasMounted = mountedPanes.delete(paneId);
  const wasFocused = focusedByPane.delete(paneId);
  if (wasMounted || wasFocused) notifyFocus(paneId);
}

/** Every chat open as another chat's tab in a full-screen workbench right now. */
export function mountedHostedChats(): HostedChat[] {
  const chats: HostedChat[] = [];
  for (const paneChat of mountedPanes.values()) {
    for (const chatId of hostedChatsForWorkspace(paneChat.workspaceId)) {
      if (chatId !== paneChat.chatId) chats.push({ workspaceId: paneChat.workspaceId, chatId });
    }
  }
  return chats;
}

/**
 * The other chat a full-screen workbench is showing, or null when it shows
 * (or last showed) the pane's own conversation, or isn't full screen.
 */
export function focusedHostedChat(paneId: string): HostedChat | null {
  return mountedPanes.has(paneId) ? focusedByPane.get(paneId) ?? null : null;
}

export function setFocusedChatTab(paneId: string, chat: HostedChat | null): void {
  const current = focusedByPane.get(paneId) ?? null;
  if (sameChat(current, chat) || (!current && !chat)) return;
  if (chat) focusedByPane.set(paneId, { workspaceId: chat.workspaceId, chatId: chat.chatId });
  else focusedByPane.delete(paneId);
  notifyFocus(paneId);
}

export function isUnmountingChatTabs(paneId: string): boolean {
  return unmounting.has(paneId);
}

export function clearWorkbenchChatTabsForTests(): void {
  fullScreenWorkspaces.clear();
  tabsByWorkspace.clear();
  mountedPanes.clear();
  focusedByPane.clear();
  focusListeners.clear();
  unmounting.clear();
}

// ── Dockview reconciliation ──────────────────────────────────────────────────

type ChatTabParams = { paneId: string; workspaceId: string; chatId: string };

function chatTabGroup(api: DockviewApi) {
  return api.getPanel(PANE_CHAT_TAB_ID)?.group ?? api.activeGroup ?? api.groups[0];
}

/** Index right after the last chat tab in `group`, so chats stay together up front. */
function afterLastChatTab(group: NonNullable<ReturnType<typeof chatTabGroup>>): number {
  let index = 0;
  group.panels.forEach((panel, position) => {
    if (isChatTabPanelId(panel.id)) index = position + 1;
  });
  return index;
}

/** Adds the tab for `chat` (the pane's own when null) unless it is already there. */
export function ensureChatTabPanel(
  api: DockviewApi,
  params: ChatTabParams,
  chat: HostedChat | null,
  { activate }: { activate: boolean },
): void {
  const id = chat ? hostedChatTabIdFor(chat.workspaceId, chat.chatId) : PANE_CHAT_TAB_ID;
  const existing = api.getPanel(id);
  if (existing) {
    if (activate) existing.api.setActive();
    return;
  }
  const group = chatTabGroup(api);
  api.addPanel({
    id,
    component: CHAT_TAB_COMPONENT_ID,
    params: chat
      ? { ...params, hostedWorkspaceId: chat.workspaceId, hostedChatId: chat.chatId }
      : params,
    // Chat tabs keep their DOM while another tab is showing, so a transcript
    // never loses its scroll position or re-measures on a tab switch.
    renderer: 'always',
    inactive: !activate,
    ...(group
      ? { position: { referenceGroup: group, direction: 'within' as const, index: chat ? afterLastChatTab(group) : 0 } }
      : {}),
  });
}

/**
 * Full screen began for the pane's workspace: its chat and the workspace's
 * other open chats get their tabs, and the reader lands on the pane's chat,
 * the one they were reading, whichever tool tab was active before.
 */
export function mountChatTabs(api: DockviewApi, params: ChatTabParams): void {
  ensureChatTabPanel(api, params, null, { activate: false });
  for (const chatId of hostedChatsForWorkspace(params.workspaceId)) {
    if (chatId === params.chatId) continue;
    ensureChatTabPanel(api, params, { workspaceId: params.workspaceId, chatId }, { activate: false });
  }
  // Activating once every tab is in also repaints the content area, which
  // inserting always-rendered tabs ahead of the active one leaves blank.
  api.getPanel(PANE_CHAT_TAB_ID)?.api.setActive();
}

/** Full screen ended: remove the chat tabs but remember which chats were open. */
export function unmountChatTabs(paneId: string, api: DockviewApi): void {
  unmounting.add(paneId);
  try {
    for (const panel of [...api.panels]) {
      if (isChatTabPanelId(panel.id)) api.removePanel(panel);
    }
  } finally {
    unmounting.delete(paneId);
  }
}
