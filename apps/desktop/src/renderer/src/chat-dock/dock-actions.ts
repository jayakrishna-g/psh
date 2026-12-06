import { secondaryViewForTool, type SecondarySidebarView } from './secondary-navigation-tools';
export type { SecondarySidebarView } from './secondary-navigation-tools';
/**
 * Imperative API for the ChatDock and its per-pane mini-docks.
 *
 * Each visited Space retains an outer ChatDock instance. Each panel hosts a
 * `ChatPanel`, which itself owns a nested mini-dockview. We hold the api
 * references in module-scope so call sites (sidebar clicks, keyboard
 * shortcuts, command palette, chat-shell handlers) can drive the docks
 * without prop-drilling.
 */

import type { DockviewApi, DockviewGroupPanel } from 'dockview';
import type { AnnotationTarget } from 'cairnly-runtime-bindings/scratchpad';
import type { ComposerScratchReference } from '@/features/chat/composer/nodes/ComposerScratchRefNode';
import i18n from '@/lib/i18n';
import {
  getChatSidePanelState,
  getAllPaneStates,
  getPaneState,
  newPaneId,
  patchChatSidePanelState,
  removePaneState,
  setPaneState,
  type ChatSidePanelState,
  type PaneToolId,
} from './conversation-pane-state-store';
import {
  ATTACHMENT_PANEL_COMPONENT_ID,
  CONNECTION_LOG_PANEL_COMPONENT_ID,
  FILE_PANEL_COMPONENT_ID,
  TOOL_PANEL_IDS,
  attachmentPanelIdForRef,
  connectionLogPanelIdForHost,
  draftAttachmentPanelIdForRef,
  filePanelIdForPath,
  normalizeFilePanelPath,
  paneToolIdForPanelId,
  CHAT_TAB_COMPONENT_ID,
  NEW_CHAT_TAB_ID,
  PANE_CHAT_TAB_ID,
  hostedChatTabIdFor,
} from './tool-panels';
import { terminalPtyId } from './shell-navigation';
import {
  addHostedChat,
  ensureChatTabPanel,
  focusedHostedChat,
  forgetPaneChatTabs,
  forgetWorkspaceChatTabs,
  mountedHostedChats,
  rememberPaneChatAsTab,
  removeHostedChatsWhere,
  workbenchPaneChat,
  type HostedChat,
} from './workbench-chat-tabs';
import { useActiveChatStore } from '@/state/active-chat-store';
import { getElectronAPI } from '@/lib/rpc';
import { NEW_CHAT_DRAFT_CHAT_ID } from '@/features/chat/lib/new-chat-draft';
import { acceptsWorkspace, getActiveRootDock, getRootDockForPane, getRootDocks } from './root-dock-registry';

/** A dockview panel position, as accepted by `DockviewApi.addPanel`. */
type DockPanelPosition = Parameters<DockviewApi['addPanel']>[0]['position'];

/**
 * Push the current set of open-pane chatIds into the active-chat store.
 * Called after every mutation that adds/removes a pane, swaps a pane's
 * chat or moves a full-screen workbench to another chat tab. The sidebar
 * highlights the chat every pane shows (not just the focused pane's).
 *
 * Filters open chat targets to panes that still exist in the dock —
 * otherwise stale entries from a previous session in the pane state cache
 * would show as "open" in the sidebar.
 */
export function syncOpenedChats(): void {
  const api = getChatDockApi();
  const states = getAllPaneStates();
  const chats: Array<{ workspaceId: string; chatId: string }> = [];
  const shownChats: Array<{ workspaceId: string; chatId: string }> = [];
  const fullScreenWorkspaceIds = new Set<string>();
  for (const [paneId, state] of Object.entries(states)) {
    // Only panes on screen count: the chat dock's, or without it (the new
    // chat page) those whose workbench is mounted. Panes of an earlier dock
    // leave their state behind, and it would light chats no longer shown.
    if (api ? !api.getPanel(paneId) : getRootDockForPane(paneId) || !miniDockApis.has(paneId)) continue;
    const paneChat = state.workspaceId && state.chatId
      ? { workspaceId: state.workspaceId, chatId: state.chatId }
      : null;
    if (paneChat) chats.push(paneChat);
    // A full-screen pane stands for its whole workspace; the sidebar marks it.
    const bound = workbenchPaneChat(paneId);
    if (bound) fullScreenWorkspaceIds.add(bound.workspaceId);
    // Its chats are tabs, and it shows the one the reader is on.
    const shown = focusedHostedChat(paneId) ?? paneChat;
    if (shown) shownChats.push(shown);
  }
  // Chats open as tabs in a full-screen workbench stay mounted too.
  chats.push(...mountedHostedChats());
  useActiveChatStore.getState().setOpenedChats(chats, fullScreenWorkspaceIds, shownChats);
}

const miniDockApis = new Map<string, DockviewApi>();
let sidebarToggleFn: (() => void) | null = null;

/** Live conversations needing lifecycle reconciliation, including hidden roots. */
export function getRetainedChatTargets(): Array<{ workspaceId: string; chatId: string }> {
  const chats = new Map<string, { workspaceId: string; chatId: string }>();
  for (const [paneId, state] of Object.entries(getAllPaneStates())) {
    if (!getRootDockForPane(paneId) && !miniDockApis.has(paneId)) continue;
    if (state.workspaceId && state.chatId) {
      chats.set(`${state.workspaceId}\u001f${state.chatId}`, { workspaceId: state.workspaceId, chatId: state.chatId });
    }
  }
  for (const chat of mountedHostedChats()) chats.set(`${chat.workspaceId}\u001f${chat.chatId}`, chat);
  return [...chats.values()];
}

// ── Outer chat dock api registration ─────────────────────────────────────────

export function getChatDockApi(): DockviewApi | null {
  return getActiveRootDock();
}

export function getChatDockApis(): DockviewApi[] {
  return getRootDocks().map(dock => dock.api);
}

// ── Mini-dock api registration ───────────────────────────────────────────────

export function setMiniDockApi(paneId: string, api: DockviewApi | null): void {
  if (api == null) miniDockApis.delete(paneId);
  else miniDockApis.set(paneId, api);
}

export function getMiniDockApi(paneId: string): DockviewApi | null {
  return miniDockApis.get(paneId) ?? null;
}

/** Panels in any dock (chat panes, their tool docks) whose params name a project by id. */
type WorkspacePanelDock = { panels: ReadonlyArray<{ params?: Record<string, unknown>; api: { updateParameters: (params: Record<string, unknown>) => void } }> };

/**
 * A project now goes by another id: re-point every open panel that names
 * the old one. Done before the Spaces list the new id, which would otherwise
 * close the panes whose project left the Space.
 */
export function moveDockPanelsToWorkspace(
  from: string,
  to: string,
  docks: readonly WorkspacePanelDock[] = [...getChatDockApis(), ...miniDockApis.values()],
): number {
  let moved = 0;
  for (const dock of docks) {
    for (const panel of dock.panels) {
      if (panel.params?.workspaceId !== from) continue;
      panel.api.updateParameters({ workspaceId: to });
      moved += 1;
    }
  }
  return moved;
}

/** The single shell around the nested tool docks owns visibility and expansion. */
export type MiniDockHost = {
  setVisible: (visible: boolean) => void;
  isVisible: () => boolean;
  toggleMaximized: () => void;
  isMaximized: () => boolean;
};
const miniDockHosts = new Map<string, MiniDockHost>();
export function setMiniDockHost(paneId: string, host: MiniDockHost | null): void {
  if (host) miniDockHosts.set(paneId, host);
  else miniDockHosts.delete(paneId);
}
export function getMiniDockHost(paneId: string): MiniDockHost | undefined {
  return miniDockHosts.get(paneId);
}

type SecondarySidebarController = {
  /** Shows `view` beside the workbench until the tab in view changes. */
  show: (view: SecondarySidebarView) => void;
  isActive: (view: SecondarySidebarView) => boolean;
};
const secondarySidebars = new Map<string, SecondarySidebarController>();
export function setSecondarySidebar(paneId: string, sidebar: SecondarySidebarController | null): void {
  if (sidebar) secondarySidebars.set(paneId, sidebar);
  else secondarySidebars.delete(paneId);
}

/**
 * Open `url` in the integrated browser for `paneId` (or the active pane).
 * Each call adds a NEW browser panel as its own tab in the mini-dock's tools
 * group (mirroring `addTerminalPanel` — every terminal is its own tab), and
 * activates it. Returns the created panel id, or null when there is no
 * pane/mini-dock to target (e.g. standalone mount) so the caller can fall
 * back to the OS browser.
 */
export function openUrlInBrowserPane(
  paneId: string | null | undefined,
  url: string,
  opts: { activate?: boolean } = {},
): string | null {
  const targetPane = paneId ?? getActivePaneId();
  if (!targetPane) return null;
  return addBrowserPanel(targetPane, { url, activate: opts.activate });
}

/**
 * Add a browser panel as its own tab in the pane's tools group, like
 * `addTerminalPanel` does for terminals. Each call is a new tab: the panel id is
 * freshly minted rather than the tool's fixed id, so a pane can hold as many
 * browsers as the user opens. Without a `url` the panel opens empty, on its
 * start page. Returns the created panel id, or null when the pane has no
 * mini-dock (e.g. a standalone mount). Pass `activate: false` to add the tab
 * without focusing it.
 */
export function addBrowserPanel(
  paneId: string,
  opts: { url?: string; position?: DockPanelPosition; activate?: boolean } = {},
): string | null {
  const api = getMiniDockApi(paneId);
  if (!api) return null;
  const state = getPaneState(paneId);
  if (!state) return null;

  const params = panelParamsForState(paneId, state, { browserUrl: opts.url });
  const id = browserPanelId();
  api.addPanel({
    id,
    component: TOOL_PANEL_IDS.browser,
    title: opts.url ? browserTabTitle(opts.url) : toolTitle('browser'),
    params,
    position: opts.position ?? getToolAreaPosition(api),
    // A background tab joins the strip without taking focus (dockview
    // activates a new panel unless told not to) and still mounts its page, so
    // it loads, and an agent can drive it, before anyone looks at it.
    ...(opts.activate === false ? { inactive: true, renderer: 'always' as const } : {}),
  });
  // A background tab must not steal the foreground or become the remembered
  // tool — a modified click means "have this ready", not "show me this".
  if (opts.activate !== false) {
    api.getPanel(id)?.api.setActive();
    persistActiveTool(paneId, 'browser');
  }
  return id;
}

/** Keep existing editor splits intact and create an empty Files tab only as needed. */
function prepareFilesDock(targetPane: string, api: DockviewApi) {
  const active = api.activePanel;
  const panel = active ?? api.panels.find((candidate) => paneToolIdForPanelId(candidate.id) === 'files');
  if (panel) return panel;
  if (!createToolPanel(targetPane, 'files')) return null;
  return api.getPanel(TOOL_PANEL_IDS.files) ?? null;
}

export type FileDropTarget = {
  group: DockviewGroupPanel;
  position: 'center' | 'left' | 'right' | 'top' | 'bottom';
  index?: number;
};

/** Reuse an empty Files tab; subsequent files open as tabs in the chosen group. */
export function openFileInFilesPane(
  paneId: string | null | undefined,
  relPath: string,
  location?: { line: number; column?: number },
  dropTarget?: FileDropTarget,
): boolean {
  const targetPane = paneId ?? getActivePaneId();
  if (!targetPane) return false;
  const api = getMiniDockApi(targetPane);
  const state = getPaneState(targetPane);
  const filePath = normalizeFilePanelPath(relPath);
  if (!api || !state || !filePath) return false;
  const anchor = prepareFilesDock(targetPane, api);
  if (!anchor) return false;

  const fileLocation = { ...location, requestId: crypto.randomUUID() };
  // `anchor` is the active panel whenever there is one, so this is the chooser
  // the user is looking at; a drop targets its own spot instead.
  const chooser = dropTarget ? undefined : activeChooser(api);
  // The first file may live in the original tool-files panel, so identity is
  // the file parameter rather than the deterministic id alone.
  let panel = api.panels.find((candidate) => (
    paneToolIdForPanelId(candidate.id) === 'files'
    && candidate.params?.filePath === filePath
  ));
  const current = dropTarget?.group.activePanel ?? anchor;
  if (!panel && (!dropTarget || dropTarget.position === 'center')
    && current?.api.component === TOOL_PANEL_IDS.files
    && !current.params?.filePath) {
    panel = current;
  }
  const direction = dropTarget?.position === 'top' ? 'above'
    : dropTarget?.position === 'bottom' ? 'below'
      : dropTarget?.position === 'center' ? 'within' : dropTarget?.position;
  if (!panel) {
    panel = api.addPanel({
      id: filePanelIdForPath(filePath),
      component: FILE_PANEL_COMPONENT_ID,
      title: filePath.split('/').at(-1) ?? filePath,
      params: panelParamsForState(targetPane, state, { filePath, fileLocation }),
      position: dropTarget
        ? { referenceGroup: dropTarget.group, direction, index: dropTarget.index }
        : chooser ? getReplacementPosition(chooser)
          : { referenceGroup: anchor.group, direction: 'within' },
    });
  } else {
    panel.api.setTitle(filePath.split('/').at(-1) ?? filePath);
    panel.api.updateParameters({
      ...panel.api.getParameters<ChatPanelParams>(),
      ...panelParamsForState(targetPane, state, { filePath, fileLocation }),
    });
    // Dockview removes an empty source group during moveTo. A center drop
    // back onto the same group must not remove its only panel and group.
    if (dropTarget && (panel.group !== dropTarget.group || dropTarget.position !== 'center'
      || (dropTarget.index !== undefined && panel.group.panels.length > 1))) {
      panel.api.moveTo({ group: dropTarget.group, position: dropTarget.position, index: dropTarget.index });
    }
  }
  if (panel.group && !panel.group.api.isVisible) panel.group.api.setVisible(true);
  panel.api.setActive();
  if (chooser) api.removePanel(chooser);
  patchChatSidePanelState(state.workspaceId, state.chatId, { filePath });
  persistActiveTool(targetPane, 'files');
  return true;
}

/**
 * The "New tab" chooser the user is looking at, if any. A file or Git diff
 * picked while it is up takes its place instead of opening wherever the tool
 * area happens to be.
 */
function activeChooser(api: DockviewApi) {
  const active = api.activePanel;
  return active?.api.component === MINI_DOCK_ADD_PANEL_COMPONENT ? active : undefined;
}

/**
 * Open (or re-focus) one Git workbench tab. Diffs and commit diffs share the
 * whole sequence — chooser replacement, un-hiding a collapsed group, marking
 * Git active — so they cannot drift apart.
 */
function openGitWorkbenchPanel(
  paneId: string,
  id: string,
  title: string,
  params: Record<string, unknown>,
): boolean {
  const api = getMiniDockApi(paneId);
  const state = getPaneState(paneId);
  if (!api || !state) return false;
  const chooser = activeChooser(api) ?? (id === 'tool-git:changes' ? undefined : api.getPanel('tool-git:changes'));
  let panel = api.getPanel(id);
  if (!panel) panel = api.addPanel({
    id, component: TOOL_PANEL_IDS.git, title,
    params: { ...panelParamsForState(paneId, state), ...params },
    position: chooser ? getReplacementPosition(chooser) : getToolAreaPosition(api),
  });
  else panel.api.updateParameters({ ...panel.api.getParameters<ChatPanelParams>(), ...params });
  if (panel.group && !panel.group.api.isVisible) panel.group.api.setVisible(true);
  panel.api.setActive();
  if (chooser) api.removePanel(chooser);
  persistActiveTool(paneId, 'git');
  return true;
}

/** Git navigation lives in the secondary sidebar; patches open in the workbench. */
export function openGitDiffInPane(paneId: string, file: import('@shared/git-types').GitFile): boolean {
  return openGitWorkbenchPanel(
    paneId,
    `tool-git:${encodeURIComponent(file.repositoryPath ?? '.')}:${file.area ?? 'all'}:${encodeURIComponent(file.path)}`,
    `${file.path.split('/').at(-1)} (${file.area === 'staged' ? 'Index' : 'Diff'})`,
    { gitFile: file },
  );
}

/** Historical diffs share the Git workbench, with one tab per repository/commit. */
export function openGitCommitInPane(paneId: string, commit: import('cairnly-runtime-bindings/git').GitGraphCommit, repositoryPath: string, commitPath?: string): boolean {
  return openGitWorkbenchPanel(
    paneId,
    `tool-git-commit:${encodeURIComponent(repositoryPath)}:${commit.hash}:${commitPath === undefined ? "all" : `file:${encodeURIComponent(commitPath)}`}`,
    `${commit.hash.slice(0, 8)} · ${commitPath ?? commit.message}`,
    { gitCommit: commit, repositoryPath, commitPath },
  );
}

/** Open the Desktop-owned log for an SSH host in the active pane's Files dock. */
export function openConnectionLogInFilesPane(
  paneId: string | null | undefined,
  connection: { hostId: string; path: string },
): boolean {
  const targetPane = paneId ?? getActivePaneId();
  if (!targetPane || !connection.hostId || !connection.path) return false;
  const api = getMiniDockApi(targetPane);
  const state = getPaneState(targetPane);
  if (!api || !state) return false;
  const explorer = prepareFilesDock(targetPane, api);
  if (!explorer) return false;

  const id = connectionLogPanelIdForHost(connection.hostId);
  const title = connection.path.split(/[\\/]/).at(-1) ?? connection.path;
  const params = panelParamsForState(targetPane, state, {
    connectionLogHostId: connection.hostId,
    connectionLogPath: connection.path,
  });
  let panel = api.getPanel(id);
  if (!panel) {
    api.addPanel({
      id,
      component: CONNECTION_LOG_PANEL_COMPONENT_ID,
      title,
      params,
      position: explorer.group
        ? { referenceGroup: explorer.group, direction: 'within' }
        : getToolAreaPosition(api),
    });
    panel = api.getPanel(id);
  } else {
    panel.api.setTitle(title);
    panel.api.updateParameters({
      ...panel.api.getParameters<ChatPanelParams>(),
      ...params,
    });
  }
  if (!panel) return false;
  if (panel.group && !panel.group.api.isVisible) panel.group.api.setVisible(true);
  panel.api.setActive();
  persistActiveTool(targetPane, 'files');
  return true;
}

export type ChatAttachmentPanelInput = {
  refId: string;
  displayName: string;
  mediaType: string;
  sizeBytes: number;
};

export type DraftAttachmentPanelInput = ChatAttachmentPanelInput & {
  draftId: string;
};

/** Open immutable bytes claimed by this Chat in a peer tab of the Files side panel. */
export function openChatAttachmentInPane(
  paneId: string | null | undefined,
  attachment: ChatAttachmentPanelInput,
): boolean {
  const targetPane = paneId ?? getActivePaneId();
  if (!targetPane) return false;
  const api = getMiniDockApi(targetPane);
  const state = getPaneState(targetPane);
  if (!api || !state || !attachment.refId || !attachment.displayName) return false;

  const explorer = prepareFilesDock(targetPane, api);
  if (!explorer) return false;

  const id = attachmentPanelIdForRef(state.chatId, attachment.refId);
  let panel = api.getPanel(id);
  const params = panelParamsForState(targetPane, state, {
    attachmentRefId: attachment.refId,
    attachmentName: attachment.displayName,
    attachmentMediaType: attachment.mediaType,
    attachmentSizeBytes: attachment.sizeBytes,
  });
  if (!panel) {
    api.addPanel({
      id,
      component: ATTACHMENT_PANEL_COMPONENT_ID,
      title: attachment.displayName,
      params,
      position: explorer.group
        ? { referenceGroup: explorer.group, direction: 'within' }
        : getToolAreaPosition(api),
    });
    panel = api.getPanel(id);
  } else {
    panel.api.updateParameters({
      ...panel.api.getParameters<ChatPanelParams>(),
      ...params,
    });
  }
  if (!panel) return false;
  if (panel.group && !panel.group.api.isVisible) panel.group.api.setVisible(true);
  panel.api.setActive();
  persistActiveTool(targetPane, 'files');
  return true;
}

/** Open bytes staged in a composer draft in a peer tab of the Files side panel. */
export function openDraftAttachmentInPane(
  paneId: string | null | undefined,
  attachment: DraftAttachmentPanelInput,
): boolean {
  const targetPane = paneId ?? getActivePaneId();
  if (!targetPane) return false;
  const api = getMiniDockApi(targetPane);
  const state = getPaneState(targetPane);
  if (
    !api
    || !state
    || !attachment.draftId
    || !attachment.refId
    || !attachment.displayName
  ) return false;

  const explorer = prepareFilesDock(targetPane, api);
  if (!explorer) return false;

  const id = draftAttachmentPanelIdForRef(attachment.draftId, attachment.refId);
  let panel = api.getPanel(id);
  const params = panelParamsForState(targetPane, state, {
    attachmentDraftId: attachment.draftId,
    attachmentRefId: attachment.refId,
    attachmentName: attachment.displayName,
    attachmentMediaType: attachment.mediaType,
    attachmentSizeBytes: attachment.sizeBytes,
  });
  if (!panel) {
    api.addPanel({
      id,
      component: ATTACHMENT_PANEL_COMPONENT_ID,
      title: attachment.displayName,
      params,
      position: explorer.group
        ? { referenceGroup: explorer.group, direction: 'within' }
        : getToolAreaPosition(api),
    });
    panel = api.getPanel(id);
  } else {
    panel.api.updateParameters({
      ...panel.api.getParameters<ChatPanelParams>(),
      ...params,
    });
  }
  if (!panel) return false;
  if (panel.group && !panel.group.api.isVisible) panel.group.api.setVisible(true);
  panel.api.setActive();
  persistActiveTool(targetPane, 'files');
  return true;
}

/**
 * Move any open attachment tabs from their mutable draft owner to the Chat
 * that just accepted the draft. Without this handoff, a tab opened before
 * submit keeps requesting the draft route after claim/finalize makes that
 * route intentionally unavailable.
 */
export function promoteDraftAttachmentPanelsInPane(
  paneId: string | null | undefined,
  draftId: string,
  chatId: string,
): void {
  const targetPane = paneId ?? getActivePaneId();
  if (!targetPane || !draftId || !chatId) return;
  const api = getMiniDockApi(targetPane);
  if (!api) return;

  const previousActiveId = api.activePanel?.id ?? null;
  let promotedActiveId: string | null = null;
  const draftPanels = Array.from(api.panels).filter((panel) => (
    panel.api.getParameters<ChatPanelParams>().attachmentDraftId === draftId
  ));

  for (const draftPanel of draftPanels) {
    const current = draftPanel.api.getParameters<ChatPanelParams>();
    const refId = current.attachmentRefId;
    if (!refId) continue;
    const id = attachmentPanelIdForRef(chatId, refId);
    const params: ChatPanelParams = {
      ...current,
      chatId,
      attachmentDraftId: undefined,
    };
    let chatPanel = api.getPanel(id);
    if (!chatPanel) {
      api.addPanel({
        id,
        component: ATTACHMENT_PANEL_COMPONENT_ID,
        title: current.attachmentName ?? toolTitle('files'),
        params,
        position: draftPanel.group
          ? { referenceGroup: draftPanel.group, direction: 'within' }
          : getToolAreaPosition(api),
      });
      chatPanel = api.getPanel(id);
    } else {
      chatPanel.api.updateParameters({
        ...chatPanel.api.getParameters<ChatPanelParams>(),
        ...params,
      });
    }
    if (!chatPanel) continue;
    if (previousActiveId === draftPanel.id) promotedActiveId = chatPanel.id;
    draftPanel.api.close();
  }

  const activeId = promotedActiveId ?? previousActiveId;
  if (activeId) api.getPanel(activeId)?.api.setActive();
}

// ── Composer image-attachment handlers ───────────────────────────────────────
// Each chat composer registers its image `addFiles` so surfaces in OTHER panels
// of the same pane (e.g. the "add slide to chat" button in the pptx viewer) can
// drop an image straight into the composer's pending attachments — exactly
// where a pasted screenshot lands. Keyed by paneId, in-memory, never persisted.

type ComposerImageHandler = (files: File[]) => void;

const composerImageHandlers = new Map<string, ComposerImageHandler>();

export function registerComposerImageHandler(
  paneId: string,
  handler: ComposerImageHandler | null,
): void {
  if (handler == null) composerImageHandlers.delete(paneId);
  else composerImageHandlers.set(paneId, handler);
}

/**
 * Attach `files` (images) to the composer of `paneId` (or the active pane).
 * Returns false when no composer is registered for the target pane, so callers
 * can fall back (e.g. copy the image to the clipboard instead).
 */
export function attachImagesToComposer(
  paneId: string | null | undefined,
  files: File[],
): boolean {
  const targetPane = paneId ?? getActivePaneId();
  if (!targetPane) return false;
  const handler = composerImageHandlers.get(targetPane);
  if (!handler) return false;
  handler(files);
  return true;
}

// ── Composer fill handlers ──────────────────────────────────────────────────
// Let a panel in a pane (e.g. an artifact that failed to render) put a prompt
// in the pane's composer for the user to read, edit and send. Keyed by
// paneId, in-memory, never persisted.

type ComposerFillHandler = (text: string) => void;

const composerFillHandlers = new Map<string, ComposerFillHandler>();

export function registerComposerFillHandler(paneId: string, handler: ComposerFillHandler | null): void {
  if (handler == null) composerFillHandlers.delete(paneId);
  else composerFillHandlers.set(paneId, handler);
}

/**
 * Replace the draft in the composer of `paneId` (or the active pane) with
 * `text` and focus it, as picking a suggestion does. Returns false when no
 * composer is registered for the target pane.
 */
export function fillComposer(paneId: string | null | undefined, text: string): boolean {
  const targetPane = paneId ?? getActivePaneId();
  if (!targetPane) return false;
  const handler = composerFillHandlers.get(targetPane);
  if (!handler) return false;
  handler(text);
  return true;
}

// ── Composer annotation handlers ────────────────────────────────────────────

export type ComposerAnnotationRequest = {
  comment: string;
  target: AnnotationTarget;
  quotedText: string;
};

type ComposerAnnotationHandler = {
  add(request: ComposerAnnotationRequest): Promise<ComposerScratchReference>;
  edit(
    reference: ComposerScratchReference,
    request: ComposerAnnotationRequest,
  ): Promise<ComposerScratchReference>;
};

const composerAnnotationHandlers = new Map<string, ComposerAnnotationHandler>();

export function registerComposerAnnotationHandler(
  paneId: string,
  handler: ComposerAnnotationHandler | null,
): void {
  if (handler == null) composerAnnotationHandlers.delete(paneId);
  else composerAnnotationHandlers.set(paneId, handler);
}

/** Stage an annotation and insert its typed reference into the pane composer. */
export async function addAnnotationToComposer(
  paneId: string | null | undefined,
  request: ComposerAnnotationRequest,
): Promise<ComposerScratchReference | null> {
  const targetPane = paneId ?? getActivePaneId();
  if (!targetPane) return null;
  const handler = composerAnnotationHandlers.get(targetPane);
  if (!handler) return null;
  return handler.add(request);
}

/** Replace an open annotation while preserving its position in the composer. */
export async function editAnnotationInComposer(
  paneId: string | null | undefined,
  reference: ComposerScratchReference,
  request: ComposerAnnotationRequest,
): Promise<ComposerScratchReference | null> {
  const targetPane = paneId ?? getActivePaneId();
  if (!targetPane) return null;
  const handler = composerAnnotationHandlers.get(targetPane);
  if (!handler) return null;
  return handler.edit(reference, request);
}

// ── Sidebar toggle bridge (preserves the old workbench affordance) ───────────

export function registerSidebarToggle(fn: (() => void) | null): void {
  sidebarToggleFn = fn;
}

export function toggleSidebar(): void {
  sidebarToggleFn?.();
}

// ── Outer chat dock actions ──────────────────────────────────────────────────

export type ChatPanelParams = {
  paneId: string;
  workspaceId: string;
  chatId: string;
  attachPtyId?: string;
  terminalName?: string;
  /** Workspace-relative path for a dynamic file surface. */
  filePath?: string;
  fileLocation?: { line?: number; column?: number; requestId: string };
  /** Host-scoped Desktop connection log for a transient Files surface. */
  connectionLogHostId?: string;
  connectionLogPath?: string;
  attachmentRefId?: string;
  attachmentDraftId?: string;
  attachmentName?: string;
  attachmentMediaType?: string;
  attachmentSizeBytes?: number;
  /** Initial URL for a browser panel opened via `openUrlInBrowserPane`. */
  browserUrl?: string;
};

function findPaneForChat(workspaceId: string, chatId: string): string | null {
  const states = getAllPaneStates();
  for (const [paneId, state] of Object.entries(states)) {
    if (state.workspaceId === workspaceId && state.chatId === chatId) {
      const api = getChatDockApi();
      if (api?.getPanel(paneId)) return paneId;
    }
  }
  return null;
}

function patchSidePanelStateForPane(paneId: string, patch: Partial<ChatSidePanelState>): void {
  const state = getPaneState(paneId);
  if (!state) return;
  patchChatSidePanelState(state.workspaceId, state.chatId, patch);
}

/**
 * Open or focus a chat panel for `(workspaceId, chatId)`.
 *
 * Behavior:
 * - If a pane for this chat already exists, focus it (don't duplicate).
 * - Else if there's an active chat pane, REPLACE its chat in place — the
 *   pane keeps its paneId and position, while side-panel state is restored
 *   from the target chat.
 * - Else (no panes open) create a new pane.
 *
 * Use `splitChatPanel` when you want to always create a new pane (drag/drop,
 * the split-pane menu option, etc.).
 */
export function openChatPanel(workspaceId: string, chatId: string): string | null {
  const api = getChatDockApi();
  if (!api || !acceptsWorkspace(api, workspaceId)) return null;

  // A full-screen workspace keeps the reader where they are: its own chats
  // open as tabs instead of replacing the conversation.
  const activePaneId = api.activePanel?.id;
  if (activePaneId && openChatInWorkbench(activePaneId, workspaceId, chatId)) return activePaneId;

  const existing = findPaneForChat(workspaceId, chatId);
  if (existing) {
    api.getPanel(existing)?.api.setActive();
    return existing;
  }

  const active = api.activePanel;
  if (active) {
    const paneId = active.id;
    // Leaving a full-screen workspace for another one: the chat it showed
    // stays one of its tabs, ready when the reader comes back.
    rememberPaneChatAsTab(paneId);
    setPaneState(paneId, { workspaceId, chatId });
    active.api.updateParameters({ paneId, workspaceId, chatId } satisfies ChatPanelParams);
    syncOpenedChats();
    return paneId;
  }

  const paneId = newPaneId();
  setPaneState(paneId, { workspaceId, chatId });
  api.addPanel({
    id: paneId,
    component: 'chat-pane',
    params: { paneId, workspaceId, chatId } satisfies ChatPanelParams,
  });
  api.getPanel(paneId)?.api.setActive();
  syncOpenedChats();
  return paneId;
}

/**
 * Always open a NEW pane (split view), even if a pane already exists for
 * this chat. Positioned to the right of the active pane.
 */
export function splitChatPanel(workspaceId: string, chatId: string): string | null {
  const api = getChatDockApi();
  if (!api || !acceptsWorkspace(api, workspaceId)) return null;

  const paneId = newPaneId();
  setPaneState(paneId, { workspaceId, chatId });

  const referencePanel = api.activePanel;
  api.addPanel({
    id: paneId,
    component: 'chat-pane',
    params: { paneId, workspaceId, chatId } satisfies ChatPanelParams,
    position: referencePanel
      ? { referencePanel, direction: 'right' }
      : undefined,
  });

  api.getPanel(paneId)?.api.setActive();
  syncOpenedChats();
  return paneId;
}

export function focusChatPanel(paneId: string): void {
  getChatDockApi()?.getPanel(paneId)?.api.setActive();
}

/**
 * Show a chat as a tab of the pane's full-screen workbench — the pane's own
 * conversation gets its tab focused, any other chat opens (or refocuses) its
 * own tab. Returns false when the pane's side panel is not full screen.
 */
export function openChatInWorkbench(paneId: string, workspaceId: string, chatId: string): boolean {
  const paneChat = workbenchPaneChat(paneId);
  // Full screen belongs to a workspace: only its own chats open as tabs;
  // any other chat opens regularly.
  if (!paneChat || paneChat.workspaceId !== workspaceId) return false;
  const api = getMiniDockApi(paneId);
  if (!api) return false;
  const params = { paneId, workspaceId, chatId: paneChat.chatId };
  const ownChat = paneChat.chatId === chatId;
  if (!ownChat) addHostedChat({ workspaceId, chatId });
  ensureChatTabPanel(api, params, ownChat ? null : { workspaceId, chatId }, { activate: true });
  syncOpenedChats();
  return true;
}

/**
 * A new chat's draft as a tab of the pane's full-screen workbench, the page
 * a new chat shows: the chat exists once its first message is sent, and its
 * tab then takes the draft's place. One draft per workbench, as the new chat
 * page is one per project, so asking again shows it; a workbench that is a
 * new chat's shows its own. False when the pane isn't full screen.
 */
export function openNewChatTab(paneId: string, { position }: { position?: DockPanelPosition } = {}): boolean {
  const paneChat = workbenchPaneChat(paneId);
  const api = getMiniDockApi(paneId);
  if (!paneChat || !api) return false;
  const existing = api.getPanel(paneChat.chatId === NEW_CHAT_DRAFT_CHAT_ID ? PANE_CHAT_TAB_ID : NEW_CHAT_TAB_ID);
  if (existing) {
    existing.api.setActive();
    return true;
  }
  api.addPanel({
    id: NEW_CHAT_TAB_ID,
    component: CHAT_TAB_COMPONENT_ID,
    title: i18n.t('chat:new_chat_title'),
    params: { paneId, workspaceId: paneChat.workspaceId, chatId: paneChat.chatId, newChatDraft: true },
    // Like any chat tab, the draft keeps its composer while another tab shows.
    renderer: 'always',
    ...(position ? { position } : {}),
  });
  return true;
}

/** Closes workbench tabs of chats that went away (deleted chat, removed project). */
export function closeHostedChatTabs(shouldClose: (chat: HostedChat) => boolean): void {
  const removed = removeHostedChatsWhere(shouldClose);
  for (const chat of removed) {
    const panelId = hostedChatTabIdFor(chat.workspaceId, chat.chatId);
    for (const api of miniDockApis.values()) {
      const panel = api.getPanel(panelId);
      if (panel) api.removePanel(panel);
    }
  }
  if (removed.length > 0) syncOpenedChats();
}

/** A removed workspace: close its tabs and forget that it was full screen. */
export function forgetWorkspaceWorkbench(workspaceId: string): void {
  closeHostedChatTabs((chat) => chat.workspaceId === workspaceId);
  forgetWorkspaceChatTabs(workspaceId);
}

export function getActivePaneId(): string | null {
  const activeChatPaneId = getChatDockApi()?.activePanel?.id;
  if (activeChatPaneId) return activeChatPaneId;
  // New Chat owns one transient mini-dock without mounting the outer ChatDock.
  const transientPanes = [...miniDockApis.keys()].filter(id => !getRootDockForPane(id));
  return transientPanes.length === 1 ? transientPanes[0] : null;
}

export function closeChatPanel(paneId: string): void {
  const api = getRootDockForPane(paneId)?.api;
  const panel = api?.getPanel(paneId);
  if (panel) api?.removePanel(panel);
  miniDockApis.delete(paneId);
  removePaneState(paneId);
  forgetPaneChatTabs(paneId);
  syncOpenedChats();
}

/**
 * Destroy the native browser views owned by a pane that is closing.
 *
 * Terminals get this for free: `TerminalSession` tears its PTY down in a React
 * unmount cleanup, which always runs. Browsers deliberately do NOT destroy on
 * unmount — a chat switch unmounts the side panel while the tabs must stay
 * alive for that chat's agent — so destruction is driven by the dock's
 * `onDidRemovePanel`. That event only fires for an explicit removal, and a
 * closing pane disposes the mini-dock instead, which emits nothing. Hence this
 * explicit sweep, keyed by pane rather than by panel.
 */
export function destroyPaneBrowsers(paneId: string): void {
  try {
    void getElectronAPI()
      .chatBrowserDestroyPane({ paneId })
      .catch(() => {});
  } catch {
    // Non-desktop test shells do not expose the preload bridge.
  }
}

// ── Mini-dock actions (per-pane tool switching) ──────────────────────────────
//
// The panel id doubles as the registered surface component id, so both come
// from the shared `TOOL_PANEL_IDS` table (see ./tool-panels).

const TOOL_TITLE_KEYS: Record<PaneToolId, string> = {
  terminal: 'terminal',
  git: 'git',
  browser: 'web_browser',
  plan: 'plan_panel',
  artifacts: 'artifacts_panel',
  todo: 'todos_panel',
  memory: 'memory_panel',
  tasks: 'tasks_panel',
  subagent: 'tasks_panel',
  background: 'tasks_panel',
  monitor: 'tasks_panel',
  files: 'picker_files',
  mcpApp: 'interactive_result',
};

function toolTitle(tool: PaneToolId): string {
  return i18n.t(`chat:${TOOL_TITLE_KEYS[tool]}`);
}

export const MINI_DOCK_ADD_PANEL_ID = 'tool-add';
export const MINI_DOCK_ADD_PANEL_COMPONENT = 'tool-add';

export type MiniDockAddPanelSelection =
  | {
      type: 'terminal';
      attachPtyId?: string;
      terminalName?: string;
    }
  // Browser, like terminal, opens a new tab per pick rather than revealing a
  // single shared panel — hence its own variant instead of a `tool` selection.
  | { type: 'browser' }
  // Full screen only: a new chat's draft (openNewChatTab).
  | { type: 'chat' }
  | {
      type: 'tool';
      tool: Exclude<PaneToolId, 'terminal' | 'browser' | 'mcpApp'>;
    };

function findExistingToolPanel(api: DockviewApi) {
  return api.getPanel(TOOL_PANEL_IDS.files)
    ?? Array.from(api.panels).find((panel) => paneToolIdForPanelId(panel.id) === 'files')
    ?? Array.from(api.panels).find((panel) => panel.id.startsWith('tool-terminal'))
    ?? Array.from(api.panels).find((panel) => panel.id.startsWith('tool-browser'))
    ?? api.getPanel(TOOL_PANEL_IDS.terminal)
    ?? api.getPanel(TOOL_PANEL_IDS.git)
    ?? api.getPanel(TOOL_PANEL_IDS.browser)
    ?? api.getPanel(TOOL_PANEL_IDS.plan)
    ?? api.getPanel(TOOL_PANEL_IDS.artifacts)
    ?? api.getPanel(TOOL_PANEL_IDS.todo)
    ?? api.getPanel(TOOL_PANEL_IDS.memory)
    ?? api.getPanel(TOOL_PANEL_IDS.subagent)
    ?? api.getPanel(TOOL_PANEL_IDS.background)
    ?? api.getPanel(TOOL_PANEL_IDS.monitor)
    ?? api.getPanel(TOOL_PANEL_IDS.mcpApp)
    ?? api.panels.find((panel) => panel.api.component === MINI_DOCK_ADD_PANEL_COMPONENT);
}

function persistActiveTool(paneId: string, tool: PaneToolId): void {
  getMiniDockHost(paneId)?.setVisible(true);
  if (tool === 'mcpApp') return;
  patchSidePanelStateForPane(paneId, { activeTool: tool });
}

/**
 * The panel that a tool-level action (header toggle, "reveal this tool") should
 * act on.
 *
 * Most tools are singletons living at their fixed panel id, but terminal and
 * browser can have several tabs open at once, each under a freshly minted id.
 * Looking up the fixed id alone would miss those entirely — and would then
 * create a redundant panel alongside them — so fall back to the tool's open
 * tabs, preferring the one the user is looking at.
 */
function resolveToolPanel(api: DockviewApi, tool: PaneToolId) {
  const fixed = api.getPanel(TOOL_PANEL_IDS[tool]);
  if (fixed) return fixed;

  const open = Array.from(api.panels).filter((panel) => paneToolIdForPanelId(panel.id) === tool);
  if (open.length === 0) return undefined;

  const active = api.activePanel;
  return open.find((panel) => panel.id === active?.id) ?? open[open.length - 1];
}

function groupsForTool(api: DockviewApi, tool: PaneToolId) {
  return api.groups.filter((group) => (
    group.panels.some((panel) => paneToolIdForPanelId(panel.id) === tool)
  ));
}

function allToolGroups(api: DockviewApi) {
  return api.groups.filter((group) => group.panels.some((panel) => panel.id !== 'chat'));
}

function terminalPanelId(): string {
  return `tool-terminal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function browserPanelId(): string {
  return `tool-browser-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function browserTabTitle(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '') || toolTitle('browser');
  } catch {
    return toolTitle('browser');
  }
}

function panelParamsForState(
  paneId: string,
  state: NonNullable<ReturnType<typeof getPaneState>>,
  extra: Partial<ChatPanelParams> = {},
): ChatPanelParams {
  return {
    paneId,
    workspaceId: state.workspaceId,
    chatId: state.chatId,
    ...extra,
  };
}

function getToolAreaPosition(api: DockviewApi) {
  const group = api.activeGroup ?? findExistingToolPanel(api)?.group;
  return group ? { referenceGroup: group, direction: 'within' as const } : undefined;
}

function getReplacementPosition(addPanel: ReturnType<DockviewApi['getPanel']>) {
  if (!addPanel?.group) return undefined;
  return {
    referenceGroup: addPanel.group,
    direction: 'within' as const,
    index: Math.max(0, addPanel.group.panels.indexOf(addPanel)),
  };
}

export function openMiniDockAddPanel(
  paneId: string,
  group?: DockviewGroupPanel,
  direction: 'within' | 'right' = 'within',
): boolean {
  getMiniDockHost(paneId)?.setVisible(true);
  const api = getMiniDockApi(paneId);
  if (!api) return false;
  const state = getPaneState(paneId);
  if (!state) return false;

  const id = `${MINI_DOCK_ADD_PANEL_ID}:${crypto.randomUUID()}`;

  api.addPanel({
    id,
    component: MINI_DOCK_ADD_PANEL_COMPONENT,
    title: i18n.t('chat:new_tab'),
    params: panelParamsForState(paneId, state),
    position: group ? { referenceGroup: group, direction } : getToolAreaPosition(api),
    // Beside a group, the new one takes half of it rather than an even share
    // of the whole row.
    ...(group && direction === 'right' ? { initialWidth: Math.round(group.api.width / 2) } : {}),
  });
  api.getPanel(id)?.api.setActive();
  return true;
}

/**
 * Splits a workbench group in half, as VS Code splits an editor right: the
 * new half, beside it, opens onto the New tab chooser.
 */
export function splitWorkbenchGroup(paneId: string, group: DockviewGroupPanel): boolean {
  return openMiniDockAddPanel(paneId, group, 'right');
}

/**
 * Open a new chooser tab.
 *
 * `group` targets a specific workbench group — the tab strip's `+` uses it so a
 * new tab lands in the strip the user clicked, not whichever pane happens to be
 * active. Without it, fall back to the active pane, then to the standalone
 * mini-dock that NewChatPage owns.
 */
export function openNewMiniDockPanel(
  paneId?: string,
  group?: DockviewGroupPanel,
): boolean {
  if (paneId) return openMiniDockAddPanel(paneId, group);

  const activePaneId = getActivePaneId();
  if (activePaneId) return openMiniDockAddPanel(activePaneId);

  // NewChatPage owns a mini-dock without the outer ChatDock. It is the only
  // registered mini-dock in that layout, so use it as the standalone target.
  const standalonePaneId = miniDockApis.keys().next().value as string | undefined;
  return standalonePaneId ? openMiniDockAddPanel(standalonePaneId) : false;
}

/**
 * Files reveals Explorer and keeps the chooser until a file is selected.
 * Other choices replace the in-dock chooser with the selected surface, opening it
 * in the chooser's slot (so it takes the add panel's place). Delegates to the
 * same `addTerminalPanel` / `showPaneTool` used everywhere else so the two
 * entry points can never diverge.
 */
export function replaceMiniDockAddPanel(
  paneId: string,
  addPanelId: string | undefined,
  selection: MiniDockAddPanelSelection,
): boolean {
  const api = getMiniDockApi(paneId);
  if (!api) return false;
  if (!getPaneState(paneId)) return false;

  const addPanel = addPanelId ? api.getPanel(addPanelId) : undefined;
  const position = getReplacementPosition(addPanel);
  const removeAddPanel = (): void => {
    if (addPanel) api.removePanel(addPanel);
  };

  if (selection.type === 'tool' && (selection.tool === 'files' || selection.tool === 'git')) {
    const sidebar = secondarySidebars.get(paneId);
    if (sidebar) {
      // Explorer and Git both navigate from the secondary sidebar. Keep the
      // chooser until a file or diff is picked, so a split does not disappear
      // and the pick lands in this workbench — and it replaces the chooser.
      addPanel?.api.setActive();
      sidebar.show(selection.tool === 'git' ? 'git' : 'explorer');
      if (selection.tool === 'git') persistActiveTool(paneId, 'git');
      return true;
    }
  }

  if (selection.type === 'terminal') {
    const id = addTerminalPanel(paneId, {
      attachPtyId: selection.attachPtyId,
      terminalName: selection.terminalName,
      position,
    });
    removeAddPanel();
    return id !== null;
  }

  if (selection.type === 'browser') {
    const id = addBrowserPanel(paneId, { position });
    removeAddPanel();
    return id !== null;
  }

  if (selection.type === 'chat') {
    const opened = openNewChatTab(paneId, { position });
    if (opened) removeAddPanel();
    return opened;
  }

  const shown = showPaneTool(paneId, selection.tool, position);
  removeAddPanel();
  return shown;
}

/**
 * Create the requested tool panel inside the pane's mini-dock. If another
 * tool already exists, tab into its group; otherwise create a fresh group
 * to the right of the chat panel (or at `position` when replacing the add
 * panel). No-op if the pane state is missing (mini-dock not mounted).
 */
function createToolPanel(paneId: string, tool: PaneToolId, position?: DockPanelPosition): boolean {
  const api = getMiniDockApi(paneId);
  if (!api) return false;
  const state = getPaneState(paneId);
  if (!state) return false;
  api.addPanel({
    id: TOOL_PANEL_IDS[tool],
    component: TOOL_PANEL_IDS[tool],
    title: toolTitle(tool),
    params: panelParamsForState(paneId, state),
    position: position ?? getToolAreaPosition(api),
  });
  return true;
}

export function addTerminalPanel(
  paneId: string,
  opts: { attachPtyId?: string; terminalName?: string; position?: DockPanelPosition } = {},
): string | null {
  const api = getMiniDockApi(paneId);
  if (!api) return null;
  // Repeated clicks or a second chooser must not attach the same PTY twice.
  const existing = opts.attachPtyId && api.panels.find((panel) =>
    panel.api.component === TOOL_PANEL_IDS.terminal &&
    (panel.params?.attachPtyId ?? terminalPtyId(paneId, panel.id)) === opts.attachPtyId,
  );
  if (existing) {
    focusMiniDockPanel(paneId, existing.id);
    return existing.id;
  }
  const state = getPaneState(paneId);
  if (!state) return null;
  const params = panelParamsForState(paneId, state, {
    attachPtyId: opts.attachPtyId,
    terminalName: opts.terminalName,
  });
  const id = terminalPanelId();
  api.addPanel({
    id,
    component: TOOL_PANEL_IDS.terminal,
    title: opts.terminalName ?? toolTitle('terminal'),
    params,
    position: opts.position ?? getToolAreaPosition(api),
  });
  api.getPanel(id)?.api.setActive();
  persistActiveTool(paneId, 'terminal');
  return id;
}

/** Select an agent shell in the existing Background shells workbench tab. */
export function openBackgroundShellInPane(paneId: string, shellId: string): void {
  openTaskInPane(paneId, shellId);
}

/** Select one child task in the existing Subagents workbench tab. */
export function openSubAgentTaskInPane(paneId: string, taskId: string): void {
  openTaskInPane(paneId, taskId);
}

export function openTaskInPane(paneId: string, taskId: string): void {
  if (!showPaneTool(paneId, 'tasks')) return;
  getMiniDockApi(paneId)?.getPanel(TOOL_PANEL_IDS.tasks)?.api.updateParameters({ taskId });
}

/** Show the Artifacts tab on one of the chat's artifacts; false when the pane cannot show tools yet. */
export function openArtifactInPane(paneId: string, artifactId: string): boolean {
  if (!showPaneTool(paneId, 'artifacts')) return false;
  const panel = getMiniDockApi(paneId)?.getPanel(TOOL_PANEL_IDS.artifacts);
  if (!panel) return false;
  panel.api.updateParameters({ artifactId });
  return true;
}

export function focusMiniDockPanel(paneId: string, panelId: string): boolean {
  if (panelId === TOOL_PANEL_IDS.git && secondarySidebars.has(paneId)) return showPaneTool(paneId, 'git');
  getMiniDockHost(paneId)?.setVisible(true);
  const panel = getMiniDockApi(paneId)?.getPanel(panelId);
  if (!panel) return false;
  if (panel.group && !panel.group.api.isVisible) {
    panel.group.api.setVisible(true);
  }
  panel.api.setActive();
  return true;
}

export function closeMiniDockPanel(paneId: string, panelId: string): boolean {
  const api = getMiniDockApi(paneId);
  const panel = api?.getPanel(panelId);
  if (!api || !panel) return false;
  const params = panel.api.getParameters<{
    fileDirty?: boolean;
    fileCloseRequested?: boolean;
  }>();
  if ((panel.api.component === FILE_PANEL_COMPONENT_ID || panel.api.component === TOOL_PANEL_IDS.files) && params.fileDirty) {
    panel.api.updateParameters({
      ...params,
      fileCloseRequested: true,
    });
    panel.api.setActive();
    return true;
  }
  api.removePanel(panel);
  return true;
}

/** Close the currently focused tool/file tab without ever removing chat. */
export function closeActiveMiniDockPanel(): boolean {
  const activePaneId = getActivePaneId();
  const candidates = activePaneId
    ? [[activePaneId, getMiniDockApi(activePaneId)] as const]
    : Array.from(miniDockApis.entries());

  for (const [paneId, api] of candidates) {
    const panel = api?.activePanel;
    // The pane's own conversation tab only goes away with full screen.
    if (!panel || panel.id === 'chat' || panel.id === PANE_CHAT_TAB_ID) continue;
    return closeMiniDockPanel(paneId, panel.id);
  }
  return false;
}

export function activateTool(paneId: string, tool: PaneToolId): boolean {
  if (tool === 'git' && secondarySidebars.has(paneId)) return showPaneTool(paneId, tool);
  const api = getMiniDockApi(paneId);
  if (!api) return false;
  const panel = resolveToolPanel(api, tool);
  if (!panel) return false;
  panel.api.setActive();
  persistActiveTool(paneId, tool);
  return true;
}

/**
 * Toggle a per-pane tool. Behavior:
 *   - If the tool panel doesn't exist yet, create it (in the existing tools
 *     group, or in a new group to the right of chat) and activate it.
 *   - If it exists but its group is hidden, show the group and activate it.
 *   - If it exists, the group is visible, and it's already the active tool,
 *     hide the group (collapse the side panel).
 *   - Otherwise, just activate it.
 *
 * Used by chat-shell header buttons (terminal / git / browser toggles).
 */
export function togglePaneTool(paneId: string, tool: PaneToolId): boolean {
  const sidebar = secondarySidebars.get(paneId);
  const navigationView = secondaryViewForTool(tool);
  if (tool === 'git' && sidebar) {
    const host = getMiniDockHost(paneId);
    if (host?.isVisible() && sidebar.isActive('git')) host.setVisible(false);
    else showPaneTool(paneId, 'git');
    return true;
  }
  const api = getMiniDockApi(paneId);
  if (!api) return false;
  let panel = resolveToolPanel(api, tool);

  if (!panel) {
    if (tool === 'files') sidebar?.show('explorer');
    if (navigationView) sidebar?.show(navigationView);
    if (!createToolPanel(paneId, tool)) return false;
    panel = api.getPanel(TOOL_PANEL_IDS[tool]);
    if (!panel) return false;
    panel.api.setActive();
    persistActiveTool(paneId, tool);
    return true;
  }

  if (!panel.group) return false;
  const groups = groupsForTool(api, tool);
  const host = getMiniDockHost(paneId);
  const groupVisible = host?.isVisible() ?? groups.some((group) => group.api.isVisible);
  const isActiveTool = activeToolForPane(paneId) === tool;

  if (groupVisible && isActiveTool) {
    if (host) host.setVisible(false);
    else for (const group of groups) group.api.setVisible(false);
    return true;
  }
  if (tool === 'files') sidebar?.show('explorer');
  if (navigationView) sidebar?.show(navigationView);
  for (const group of groups) group.api.setVisible(true);
  return activateTool(paneId, tool);
}

/** Toggles a tool in the focused chat's side panel (shortcuts, menus, palette). */
export function toggleActivePaneTool(tool: PaneToolId): void {
  const paneId = getActivePaneId();
  if (paneId) togglePaneTool(paneId, tool);
}

export function toggleActiveTerminal(): void {
  toggleActivePaneTool('terminal');
}

export function toggleActiveGit(): void {
  toggleActivePaneTool('git');
}

export function toggleActiveFiles(): void {
  toggleActivePaneTool('files');
}

/** Shows or hides the focused chat's whole side panel. */
export function toggleActiveToolsPanel(): void {
  const paneId = getActivePaneId();
  if (paneId) toggleToolsPanel(paneId);
}

export function addTerminalToActivePane(): void {
  const paneId = getActivePaneId();
  if (paneId) addTerminalPanel(paneId);
}

/**
 * Ensure the requested tool is visible and active without ever toggling
 * away from it. Used for programmatic flows (e.g. auto-opening the Plan
 * panel when a new plan arrives) where you don't want the "second click
 * collapses" semantics of `togglePaneTool`.
 */
export function showPaneTool(paneId: string, tool: PaneToolId, position?: DockPanelPosition): boolean {
  const sidebar = secondarySidebars.get(paneId);
  const navigationView = secondaryViewForTool(tool);
  if (tool === 'git' && sidebar) {
    // Git has no tab of its own; an empty workbench gets a chooser so the
    // panel never opens on a blank area (Files gets its empty Files tab).
    if (getMiniDockApi(paneId)?.panels.length === 0) openMiniDockAddPanel(paneId);
    sidebar.show('git');
    persistActiveTool(paneId, 'git');
    return true;
  }
  if (tool === 'files') sidebar?.show('explorer');
  if (navigationView) sidebar?.show(navigationView);
  const api = getMiniDockApi(paneId);
  if (!api) return false;
  let panel = resolveToolPanel(api, tool);

  if (!panel) {
    if (!createToolPanel(paneId, tool, position)) return false;
    panel = api.getPanel(TOOL_PANEL_IDS[tool]);
    if (!panel) return false;
    panel.api.setActive();
    persistActiveTool(paneId, tool);
    return true;
  }

  for (const group of groupsForTool(api, tool)) group.api.setVisible(true);
  return activateTool(paneId, tool);
}

/**
 * Toggle the side-panel shell. An empty workbench reopens with a fresh
 * "New tab" chooser — the strip only exists once a tab is open, and a tab is
 * the only way to pick a surface.
 */
export function toggleToolsPanel(paneId: string): void {
  const host = getMiniDockHost(paneId);
  const api = getMiniDockApi(paneId);
  if (host) {
    const shouldShow = !host.isVisible();
    if (shouldShow && api && api.panels.length === 0) openMiniDockAddPanel(paneId);
    host.setVisible(shouldShow);
    return;
  }
  if (!api) return;
  const groups = allToolGroups(api);
  const shouldShow = !groups.some((group) => group.api.isVisible);
  if (shouldShow && api.panels.length === 0) openMiniDockAddPanel(paneId);
  for (const group of groups) group.api.setVisible(shouldShow);
}

/** The tool the pane's side panel last showed, preferring the per-chat record. */
function activeToolForPane(paneId: string): PaneToolId | null {
  const state = getPaneState(paneId);
  if (!state) return null;
  return getChatSidePanelState(state.workspaceId, state.chatId)?.activeTool ?? state.activeTool ?? null;
}

/**
 * Collapse the side panel once its workbench runs out of tabs. Registered by
 * ConversationMiniDock on the dockview remove event — it keeps the
 * "close the last tab and the panel follows" behaviour in one place, shared
 * by the titlebar toggle and every surface's close button.
 */
export function collapseMiniDockIfEmpty(paneId: string, api: DockviewApi): void {
  if (api.panels.length > 0) return;
  const host = getMiniDockHost(paneId);
  if (host) host.setVisible(false);
  else for (const group of api.groups) if (group.api.isVisible) group.api.setVisible(false);
}
