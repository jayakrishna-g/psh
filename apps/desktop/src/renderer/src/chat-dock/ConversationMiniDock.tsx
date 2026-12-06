import { SecondaryNavigationProvider, SecondaryContentOutlet } from './SecondaryNavigation';
import { SecondarySidebar } from './SecondarySidebar';
import { useSecondarySidebarStore } from './secondary-sidebar-store';
import {
  normalizeSecondarySidebarView,
  secondarySidebarViewFor,
  type SecondarySidebarView,
} from './secondary-navigation-tools';
import { WorkbenchGroupActions } from './WorkbenchGroupActions';
import { terminalPtyId } from './shell-navigation';
import { ConversationDockLayout, useChatInWorkbench, useWorkbenchPaneChat } from './ConversationDockLayout';
import { ConversationVisibilityProvider } from './conversation-visibility';
import { readWorkspaceFileDrag, WORKSPACE_FILE_DRAG_TYPE } from '@/features/files/lib/file-drag';
import { isOverComposerDropZone } from '@/features/chat/scratchpad/drag-and-drop';
import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity, GitBranch, BookOpenIcon, ClipboardListIcon, ExternalLinkIcon, FileIcon, FileTextIcon, FoldersIcon, ShapesIcon, ListTodoIcon, MessageCircleMoreIcon, PaperclipIcon, SquareTerminalIcon } from 'lucide-react';
import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type IDockviewPanelProps,
  type DockviewTheme,
  type SerializedDockview,
} from 'dockview';
import 'dockview/dist/styles/dockview.css';
import { FILE_TYPE_ICON_SPRITE } from '@/features/files/components/FileTypeIcon';
import { clampFileTreeWidth, DEFAULT_FILE_TREE_WIDTH } from '@/features/files/components/FileTreeResizeHandle';
import { ChatShell } from '@/features/chat/components/chat-shell/chat-shell';
import { useChatSummary } from '@/features/chat/hooks/use-stream-state';
import {
  SSHConnectionLogPanel,
  WorkspaceFilePanel,
} from '@/features/files/components/WorkspaceFilesPanel';
import { PlanPanel } from '@/features/chat/components/plan-panel';
import { TasksPanel } from '@/features/chat/components/tasks-panel';
import { TodoPanel } from '@/features/chat/components/todo-panel';
import { ChatAttachmentPanel } from '@/features/chat/scratchpad/chat-attachment-panel';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import {
  getChatSidePanelState,
  getPaneState,
  patchChatSidePanelState,
  type PaneToolId,
} from './conversation-pane-state-store';
import {
  hasPanelComponent,
  removeEmptyDockGroups,
  sanitizeDockviewLayout,
  normalizeTaskPanels,
} from './dock-layout-guards';
import {
  observeMiniDockSnapshot,
  reportMiniDockDetached,
} from './surface-observation-reporter';
import {
  createMiniDockComponents,
  getMiniDockSurfaceComponentIdForPanelId,
  isSurfaceRestorable,
  notifySurfacePanelRemoved,
  paneToolIdForSurfacePanelId,
  registerSurfaceComponent,
} from './surface-component-registry';
import type { DockSurfacePanelParams } from '@shared/surface-display-types';
import { registerBrowserSurface } from '@/features/browser/lib/register-browser-surface';
import {
  MINI_DOCK_ADD_PANEL_COMPONENT,
  collapseMiniDockIfEmpty,
  openFileInFilesPane,
  setMiniDockApi,
  getMiniDockHost,
  closeMiniDockPanel,
  showPaneTool,
  syncOpenedChats,
} from './dock-actions';
import {
  isUnmountingChatTabs,
  isWorkspaceFullScreen,
  mountChatTabs,
  removeHostedChat,
  setFocusedChatTab,
  setWorkbenchMounted,
  unmountChatTabs,
} from './workbench-chat-tabs';
import { alwaysStartsCollapsed } from './side-panel-start';
import { MiniDockAddPanel } from './MiniDockAddPanel';
import { WorkbenchTab, chatTabTarget } from './WorkbenchTab';
import { GitDiffWorkbench } from './GitDiffWorkbench';
import { WorkbenchStripEnd, WorkbenchStripStart } from './workbench-title-bar';
import { useTerminalTargetForWorkspace } from './use-terminal-target-for-workspace';
import {
  ATTACHMENT_PANEL_COMPONENT_ID,
  CHAT_TAB_COMPONENT_ID,
  CONNECTION_LOG_PANEL_COMPONENT_ID,
  TOOL_PANEL_IDS,
  isChatTabPanelId,
} from './tool-panels';
import i18n from '@/lib/i18n';

type MiniDockProps = {
  paneId: string;
  workspaceId: string;
  chatId: string;
  renderChatPanel?: (params: PanelParams) => React.ReactNode;
};

const CAIRNLY_THEME: DockviewTheme = { name: 'cairnly', className: '' };

// ── Inner panel renderers ────────────────────────────────────────────────────

type PanelParams = DockSurfacePanelParams;

// Lazy: each opens only on demand, and each brings a large library the chat
// itself never needs (xterm for the terminal, the MCP UI client for app
// panels, the artifact viewers). A panel shows its empty surface while its
// code arrives, as the new chat draft tab below does.
const TerminalSession = lazy(() =>
  import('@/features/terminal/components/TerminalSession').then((module) => ({ default: module.TerminalSession })),
);
const ArtifactsPanel = lazy(() =>
  import('@/features/artifact/artifacts-panel').then((module) => ({ default: module.ArtifactsPanel })),
);
const McpAppPanel = lazy(() =>
  import('@/features/chat/components/chat-shell/mcp-app-panel').then((module) => ({ default: module.McpAppPanel })),
);

function TerminalPanelInner(props: IDockviewPanelProps<PanelParams>) {
  const { t } = useTranslation('chat');
  const { paneId, workspaceId, attachPtyId, terminalName } = props.params;
  const target = useTerminalTargetForWorkspace(workspaceId);
  const closePanel = useCallback(() => {
    props.api.close();
  }, [props.api]);
  if (!target && !attachPtyId) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        {t('workspace_terminal_unavailable')}
      </div>
    );
  }
  return (
    <Suspense fallback={null}>
      <TerminalSession
        ptyId={attachPtyId ?? terminalPtyId(paneId, props.api.id)}
        target={target}
        attachExisting={Boolean(attachPtyId)}
        initialName={terminalName}
        workspaceId={workspaceId}
        onClose={closePanel}
      />
    </Suspense>
  );
}

function FilesPanelInner(props: IDockviewPanelProps<PanelParams>) {
  return <FilePanelInner {...props} />;
}

function FilePanelInner(props: IDockviewPanelProps<PanelParams>) {
  const { paneId, workspaceId, filePath } = props.params;
  const title = filePath?.split('/').at(-1) ?? filePath ?? i18n.t('chat:picker_files');
  const dirtyRef = useRef(Boolean(props.params.fileDirty));

  useEffect(() => {
    props.api.setConstraints({ minimumWidth: 240, minimumHeight: 220 });
  }, [props.api]);

  useEffect(() => {
    // Strip the legacy title suffix once. Dirty state now belongs to the close
    // affordance so the filename remains stable and ellipsizes predictably.
    if (props.api.title !== title) props.api.setTitle(title);
  }, [props.api, title]);

  const handleSaveStateChange = useCallback((state: { status: string }) => {
    const dirty = state.status !== 'saved';
    if (dirtyRef.current === dirty) return;
    dirtyRef.current = dirty;
    props.api.updateParameters({
      ...props.api.getParameters<PanelParams>(),
      fileDirty: dirty,
    });
  }, [props.api]);
  const cancelClose = useCallback(() => {
    props.api.updateParameters({
      ...props.api.getParameters<PanelParams>(),
      fileCloseRequested: false,
    });
  }, [props.api]);
  const closeFilePanel = useCallback(() => {
    props.api.updateParameters({
      ...props.api.getParameters<PanelParams>(),
      fileDirty: false,
      fileCloseRequested: false,
    });
    props.api.close();
  }, [props.api]);
  return (
    <WorkspaceFilePanel
      workspaceId={workspaceId}
      paneId={paneId}
      path={filePath ?? ''}
      location={props.params.fileLocation}
      onSaveStateChange={handleSaveStateChange}
      closePromptOpen={props.params.fileCloseRequested === true}
      onCancelClose={cancelClose}
      onConfirmClose={closeFilePanel}
    />
  );
}

function ConnectionLogPanelInner(props: IDockviewPanelProps<PanelParams>) {
  const { connectionLogHostId, connectionLogPath } = props.params;
  if (!connectionLogHostId || !connectionLogPath) return null;
  return (
    <SSHConnectionLogPanel
      hostId={connectionLogHostId}
      path={connectionLogPath}
    />
  );
}

function ChatAttachmentPanelInner(props: IDockviewPanelProps<PanelParams>) {
  const {
    workspaceId,
    chatId,
    attachmentDraftId,
    attachmentRefId,
    attachmentName,
    attachmentMediaType,
    attachmentSizeBytes,
  } = props.params;
  return (
    <ChatAttachmentPanel
      workspaceId={workspaceId}
      chatId={chatId}
      draftId={attachmentDraftId}
      refId={attachmentRefId ?? ''}
      displayName={attachmentName ?? i18n.t('chat:scratchpad')}
      mediaType={attachmentMediaType ?? 'application/octet-stream'}
      sizeBytes={attachmentSizeBytes}
    />
  );
}

function GitPanelInner(props: IDockviewPanelProps<PanelParams>) {
  return <GitDiffWorkbench {...props} />;
}

function PlanPanelInner(props: IDockviewPanelProps<PanelParams>) {
  const { paneId, workspaceId, chatId } = props.params;
  return <PlanPanel paneId={paneId} workspaceId={workspaceId} chatId={chatId} />;
}

function ArtifactsPanelInner(props: IDockviewPanelProps<PanelParams>) {
  const { paneId, workspaceId, artifactId } = props.params;
  return (
    <Suspense fallback={null}>
      <ArtifactsPanel
        paneId={paneId}
        workspaceId={workspaceId}
        artifactId={artifactId}
        onSelect={(next) => props.api.updateParameters({ artifactId: next ?? undefined })}
      />
    </Suspense>
  );
}

function TodoPanelInner(props: IDockviewPanelProps<PanelParams>) {
  const { workspaceId, chatId } = props.params;
  return <TodoPanel workspaceId={workspaceId} chatId={chatId} />;
}

function MemoryPanelInner({ api }: IDockviewPanelProps<PanelParams>) {
  return <SecondaryContentOutlet tool="memory" api={api} />;
}

function TasksPanelInner(props: IDockviewPanelProps<PanelParams>) {
  const { paneId, workspaceId, chatId, taskId } = props.params;
  return <TasksPanel paneId={paneId} workspaceId={workspaceId} chatId={chatId} selectedTaskId={taskId}
    onSelectTask={taskId => props.api.updateParameters({ taskId })} />;
}

function McpAppPanelInner(props: IDockviewPanelProps<PanelParams>) {
  const { workspaceId, chatId } = props.params;
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const handleClose = useCallback(() => {
    props.api.close();
  }, [props.api]);
  return (
    <Suspense fallback={null}>
      <McpAppPanel
        chatId={chatId}
        runtimeUrl={runtimeUrl}
        workspaceId={workspaceId}
        onClose={handleClose}
      />
    </Suspense>
  );
}

function useChatTabTitle(api: IDockviewPanelProps['api'], workspaceId: string, chatId: string) {
  const summary = useChatSummary(workspaceId, chatId);
  const title = summary?.title?.trim() || i18n.t('chat:new_chat_title');
  useEffect(() => {
    if (api.title !== title) api.setTitle(title);
  }, [api, title]);
}

/**
 * A chat as a workbench tab (full-screen side panel only). The pane's own
 * conversation is handed over from the chat column; any other chat gets its
 * own ChatShell with no pane tools of its own — its links open in this
 * workbench when it belongs to the same project. A new chat's draft is the
 * new chat page itself, until its first message makes it a chat.
 */
function ChatTabPanelInner(props: IDockviewPanelProps<PanelParams>) {
  return props.params.newChatDraft ? <NewChatDraftTab {...props} /> : <ChatConversationTab {...props} />;
}

// Lazy: the new chat page hosts this workbench itself, outside full screen.
const NewChatPage = lazy(() =>
  import('@/features/chat/components/NewChatPage').then((module) => ({ default: module.NewChatPage })),
);

function NewChatDraftTab(props: IDockviewPanelProps<PanelParams>) {
  const { paneId, workspaceId } = props.params;
  const panelId = props.api.id;
  // Its chat's own tab replaces the draft once the first message is sent.
  const tab = useMemo(() => ({ paneId, close: () => closeMiniDockPanel(paneId, panelId) }), [paneId, panelId]);
  return (
    <div className="h-full min-h-0" data-workbench-chat="draft">
      <Suspense fallback={null}>
        <NewChatPage workspaceId={workspaceId} tab={tab} />
      </Suspense>
    </div>
  );
}

function ChatConversationTab(props: IDockviewPanelProps<PanelParams>) {
  const target = chatTabTarget(props.params);
  useChatTabTitle(props.api, target.workspaceId, target.chatId);
  return (
    <ConversationVisibilityProvider api={props.api}>
      {props.params.hostedChatId ? <HostedChatTab {...props} /> : <PaneChatTab />}
    </ConversationVisibilityProvider>
  );
}

function PaneChatTab() {
  const chat = useWorkbenchPaneChat();
  return <div className="h-full min-h-0" data-workbench-chat="pane">{chat}</div>;
}

function HostedChatTab(props: IDockviewPanelProps<PanelParams>) {
  const { paneId, workspaceId: hostWorkspaceId, hostedWorkspaceId, hostedChatId } = props.params;
  const panelId = props.api.id;
  const close = useCallback(() => {
    closeMiniDockPanel(paneId, panelId);
  }, [paneId, panelId]);
  if (!hostedWorkspaceId || !hostedChatId) return null;
  return (
    <div className="h-full min-h-0" data-workbench-chat="hosted">
      <ChatShell
        workspaceId={hostedWorkspaceId}
        chatId={hostedChatId}
        linkPaneId={hostedWorkspaceId === hostWorkspaceId ? paneId : undefined}
        onClose={close}
      />
    </div>
  );
}

function registerMiniDockSurfaces(): void {
  registerSurfaceComponent('tool-terminal', {
    component: TerminalPanelInner,
    icon: SquareTerminalIcon,
  });
  registerSurfaceComponent('tool-git', {
    component: GitPanelInner,
    icon: GitBranch,
  });
  registerSurfaceComponent('tool-files', {
    component: FilesPanelInner,
    icon: FoldersIcon,
  });
  registerSurfaceComponent('tool-file', {
    component: FilePanelInner,
    icon: FileIcon,
  });
  registerSurfaceComponent(CONNECTION_LOG_PANEL_COMPONENT_ID, {
    component: ConnectionLogPanelInner,
    icon: FileTextIcon,
    restorable: false,
  });
  registerSurfaceComponent(ATTACHMENT_PANEL_COMPONENT_ID, {
    component: ChatAttachmentPanelInner,
    icon: PaperclipIcon,
    // Draft owners cease to be readable after claim. Do not restore a stale
    // draft tab across New Chat navigation or an application restart; claimed
    // message attachments can immediately reopen the Chat-owned surface.
    restorable: false,
  });
  registerBrowserSurface();
  registerSurfaceComponent('tool-plan', {
    component: PlanPanelInner,
    icon: ClipboardListIcon,
  });
  registerSurfaceComponent('tool-artifacts', {
    component: ArtifactsPanelInner,
    icon: ShapesIcon,
  });
  registerSurfaceComponent('tool-todos', {
    component: TodoPanelInner,
    icon: ListTodoIcon,
  });
  registerSurfaceComponent('tool-memory', {
    component: MemoryPanelInner,
    icon: BookOpenIcon,
  });
  // Legacy tool-subagent/-background/-monitor ids resolve to this panel.
  registerSurfaceComponent('tool-tasks', { component: TasksPanelInner, icon: Activity });
  registerSurfaceComponent('tool-mcp-app', {
    component: McpAppPanelInner,
    icon: ExternalLinkIcon,
    restorable: false,
  });
  registerSurfaceComponent(CHAT_TAB_COMPONENT_ID, {
    component: ChatTabPanelInner,
    icon: MessageCircleMoreIcon,
    // Chat tabs exist only while the side panel is full screen.
    restorable: false,
  });
}

registerMiniDockSurfaces();

const COMPONENTS = {
  ...createMiniDockComponents(() => null),
  [MINI_DOCK_ADD_PANEL_COMPONENT]: MiniDockAddPanel,
};

// Persist only tool docks. Older layouts also contained chat; discard that leaf
// when migrating them into the single side-panel container.
function isRestorableMiniDockPanel(panelId: string, panel: unknown): boolean {
  if (panelId === 'chat' || panelId === 'tool-git') return false;
  const componentId = getMiniDockSurfaceComponentIdForPanelId(panelId);
  return componentId !== null && isSurfaceRestorable(componentId) && hasPanelComponent(panel, componentId);
}

function findToolPanel(api: DockviewApi, tool: PaneToolId) {
  if (tool === 'terminal') {
    return api.getPanel('tool-terminal')
      ?? Array.from(api.panels).find((panel) => panel.id.startsWith('tool-terminal'));
  }
  if (tool === 'git') return api.panels.find((panel) => paneToolIdForSurfacePanelId(panel.id) === 'git');
  if (tool === 'files') {
    return api.getPanel('tool-files')
      ?? Array.from(api.panels).find((panel) => paneToolIdForSurfacePanelId(panel.id) === 'files');
  }
  if (tool === 'browser') return api.getPanel('tool-browser');
  if (tool === 'todo') return api.getPanel('tool-todos');
  if (tool === 'artifacts') return api.getPanel('tool-artifacts');
  if (tool === 'memory') return api.getPanel('tool-memory');
  if (['tasks', 'subagent', 'background', 'monitor'].includes(tool)) return api.getPanel(TOOL_PANEL_IDS.tasks);
  if (tool === 'mcpApp') return api.getPanel('tool-mcp-app');
  return api.getPanel('tool-plan');
}

/** Any tool group (everything except the `chat` panel) currently visible? */
function anyToolGroupVisible(api: DockviewApi): boolean {
  return api.panels.some((panel) => panel.id !== 'chat' && panel.group?.api.isVisible);
}

/** Force every tool group hidden, leaving only the chat surface. */
function hideToolGroups(api: DockviewApi): void {
  for (const panel of api.panels) {
    if (panel.id !== 'chat' && panel.group?.api.isVisible) {
      panel.group.api.setVisible(false);
    }
  }
}

function revealActiveTool(api: DockviewApi, paneId: string, active: PaneToolId | undefined): void {
  if (!active) return;
  if (api.activePanel && paneToolIdForSurfacePanelId(api.activePanel.id) === active) {
    api.activePanel.api.setActive();
    return;
  }
  const panel = findToolPanel(api, active);
  if (panel) {
    panel.api.setActive();
    return;
  }
  // The tools dock was open but the panel isn't in the restored layout — open it.
  if (active !== 'git') showPaneTool(paneId, active);
}

/** Applies a saved layout, rebinding its tools to this workspace and chat; a broken one leaves the dock empty. */
function restoreMiniDockLayout(api: DockviewApi, saved: SerializedDockview, params: PanelParams) {
  try {
    // Navigation requests are transient; replaying them on mount lets each
    // visible Monaco view steal focus from the restored active dock.
    const panels = Object.fromEntries(Object.entries(saved.panels).map(([id, panel]) => [id, {
      ...panel, params: { ...panel.params, fileLocation: undefined, fileCloseRequested: false },
    }]));
    api.fromJSON({ ...saved, panels, floatingGroups: undefined, popoutGroups: undefined });
    // Rebind restored tools to this workspace and chat.
    for (const panel of api.panels) {
      const current = panel.params as PanelParams;
      panel.api.updateParameters({
        ...current,
        ...params,
        gitLoadNonce: panel.id === 'tool-git' ? undefined : current.gitLoadNonce,
      });
    }
    removeEmptyDockGroups(api);
  } catch {
    api.clear();
  }
}

// ── Component ────────────────────────────────────────────────────────────────

function ToolWorkbench({
  paneId,
  workspaceId,
  chatId,
}: MiniDockProps) {
  const apiRef = useRef<DockviewApi | null>(null);
  const [workbenchApi, setWorkbenchApi] = useState<DockviewApi | null>(null);
  const dockAreaRef = useRef<HTMLDivElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const lastLayoutRef = useRef<SerializedDockview | null>(null);
  const disposedRef = useRef(false);
  const [fileTreeWidth, setFileTreeWidth] = useState(() => clampFileTreeWidth(
    getChatSidePanelState(workspaceId, chatId)?.fileTreeWidth ?? DEFAULT_FILE_TREE_WIDTH,
  ));
  useEffect(() => {
    setFileTreeWidth(clampFileTreeWidth(
      getChatSidePanelState(workspaceId, chatId)?.fileTreeWidth ?? DEFAULT_FILE_TREE_WIDTH,
    ));
  }, [chatId, workspaceId]);

  // The navigator column stays put away until asked for (the strip's toggle,
  // Review changes, …); its activity bar picks the view, which each chat keeps.
  // Kept with the chat it was picked for, so moving to another chat reads that
  // chat's saved view instead of carrying this one over.
  const viewKey = `${workspaceId}:${chatId}`;
  const [picked, setPicked] = useState<{ key: string; view: SecondarySidebarView } | null>(null);
  const selectedView = picked?.key === viewKey
    ? picked.view
    : normalizeSecondarySidebarView(getChatSidePanelState(workspaceId, chatId)?.secondarySidebarView);
  const setSelectedView = useCallback(
    (view: SecondarySidebarView) => setPicked({ key: viewKey, view }),
    [viewKey],
  );
  const navigatorOpen = useSecondarySidebarStore((state) => state.open);
  const sidebarView = secondarySidebarViewFor({ open: navigatorOpen, selected: selectedView });

  const params = useMemo<PanelParams>(
    () => ({ paneId, workspaceId, chatId }),
    [paneId, workspaceId, chatId],
  );
  const paramsRef = useRef(params);
  React.useEffect(() => {
    paramsRef.current = params;
  }, [params]);

  const openFile = useCallback((path: string, location?: { line: number; column?: number }) => {
    openFileInFilesPane(paneId, path, location);
  }, [paneId]);

  const resizeFileTree = useCallback((width: number) => {
    const next = clampFileTreeWidth(width);
    setFileTreeWidth(next);
    patchChatSidePanelState(workspaceId, chatId, { fileTreeWidth: next });
  }, [chatId, workspaceId]);

  const handleReady = useCallback((event: DockviewReadyEvent) => {
    const api = event.api;
    apiRef.current = api;
    setMiniDockApi(paneId, api);
    setWorkbenchApi(api);

    const storedLayout = (getChatSidePanelState(workspaceId, chatId)?.miniDockState
      ?? getPaneState(paneId)?.miniDockState) as SerializedDockview | undefined;
    const saved = sanitizeDockviewLayout(normalizeTaskPanels(storedLayout, i18n.t('chat:tasks_panel')), isRestorableMiniDockPanel, paneId);
    if (saved) restoreMiniDockLayout(api, saved, params);

    // Restore the tools dock to how the user left it. Drive visibility from the
    // persisted `toolsCollapsed` flag (captured live, when `isVisible` is
    // reliable) rather than the freshly-restored layout: open it back up only
    // if it was open, and force it closed if it was collapsed. A workbench with
    // no tabs is never shown — the panel collapses (or stays collapsed) and the
    // toggle opens a fresh "New tab" chooser instead.
    const sidePanel = getChatSidePanelState(workspaceId, chatId);
    const active = sidePanel?.activeTool ?? getPaneState(paneId)?.activeTool;
    // The New Chat page is collapsed every time; a chat comes back as its reader left it.
    const wasCollapsed = alwaysStartsCollapsed(chatId) || (sidePanel?.toolsCollapsed ?? false);
    if (wasCollapsed) {
      hideToolGroups(api);
    } else if (!storedLayout) {
      // A saved empty layout means the user closed every tab. Only legacy
      // layouts without a dock snapshot should recreate the old active tool.
      revealActiveTool(api, paneId, active);
    }
    for (const group of api.groups) group.header.hidden = false;
    const host = getMiniDockHost(paneId);
    if (isWorkspaceFullScreen(workspaceId)) {
      // Opened into a workspace the reader left in full screen: come back to
      // it, landing on this chat's tab (see the chatInWorkbench effect).
      host?.setVisible(true);
      if (host && !host.isMaximized()) host.toggleMaximized();
    } else if (api.panels.length === 0) {
      host?.setVisible(false);
    } else {
      host?.setVisible(!wasCollapsed);
    }
    observeMiniDockSnapshot(paneId, api, paramsRef.current);

    api.onUnhandledDragOverEvent((event) => {
      if (event.nativeEvent.dataTransfer?.types.includes(WORKSPACE_FILE_DRAG_TYPE)) {
        event.accept();
      }
    });
    api.onWillShowOverlay((event) => {
      const transfer = event.getData();
      if (transfer && transfer.viewId !== api.id) event.preventDefault();
      // A file dropped on a hosted chat's input box is a mention, not a new tab.
      if (!transfer && isOverComposerDropZone(event.nativeEvent)) event.preventDefault();
    });
    api.onWillDrop((event) => {
      const transfer = event.getData();
      if (transfer && transfer.viewId !== api.id) event.preventDefault();
    });
    api.onDidDrop((event) => {
      const group = event.group ?? api.activeGroup;
      const payload = readWorkspaceFileDrag(
        event.nativeEvent.dataTransfer?.getData(WORKSPACE_FILE_DRAG_TYPE) ?? '',
        paramsRef.current.workspaceId,
      );
      if (!payload) return;
      if (!group) {
        payload.paths.forEach((path) => openFileInFilesPane(paneId, path));
        event.nativeEvent.preventDefault();
        event.nativeEvent.stopPropagation();
        return;
      }
      const targetIndex = event.panel ? group.panels.indexOf(event.panel) : undefined;
      for (const path of payload.paths) {
        openFileInFilesPane(paneId, path, undefined, {
          group, position: event.position, index: targetIndex,
        });
      }
      event.nativeEvent.preventDefault();
      event.nativeEvent.stopPropagation();
    });

    lastLayoutRef.current = api.toJSON();

    // Persist on layout changes + active panel changes. Debounced because
    // `onDidLayoutChange` fires on every pixel of a sash drag; storage only
    // needs the resting state, not the intermediates.
    api.onDidLayoutChange(() => {
      if (disposedRef.current) return;
      lastLayoutRef.current = api.toJSON();
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        removeEmptyDockGroups(api);
        patchChatSidePanelState(
          paramsRef.current.workspaceId,
          paramsRef.current.chatId,
          { miniDockState: lastLayoutRef.current, toolsCollapsed: !(getMiniDockHost(paneId)?.isVisible() ?? anyToolGroupVisible(api)) },
        );
        observeMiniDockSnapshot(paneId, api, paramsRef.current);
        saveTimerRef.current = null;
      }, 150);
    });
    api.onDidActivePanelChange((panel) => {
      if (!panel) return;
      // A new chat's draft has no chat yet: the chat in view stays the last one.
      if (isChatTabPanelId(panel.id) && !(panel.params as PanelParams | undefined)?.newChatDraft) {
        const hosted = panel.params as PanelParams | undefined;
        setFocusedChatTab(paneId, hosted?.hostedWorkspaceId && hosted.hostedChatId
          ? { workspaceId: hosted.hostedWorkspaceId, chatId: hosted.hostedChatId }
          : null);
        // The sidebar highlights the chat tab the reader is on.
        syncOpenedChats();
      }
      const tool: PaneToolId | null = paneToolIdForSurfacePanelId(panel.id);
      if (tool && tool !== 'mcpApp') {
        patchChatSidePanelState(
          paramsRef.current.workspaceId,
          paramsRef.current.chatId,
          { activeTool: tool },
        );
      }
      observeMiniDockSnapshot(paneId, api, paramsRef.current);
    });
    api.onDidRemovePanel((panel) => {
      if (disposedRef.current) return;
      // Closing another chat's tab closes that chat here for good; leaving
      // full screen only puts the tabs away.
      const hosted = panel.params as PanelParams | undefined;
      if (isChatTabPanelId(panel.id) && hosted?.hostedWorkspaceId && hosted.hostedChatId
        && !isUnmountingChatTabs(paneId)) {
        removeHostedChat({ workspaceId: hosted.hostedWorkspaceId, chatId: hosted.hostedChatId });
        syncOpenedChats();
      }
      notifySurfacePanelRemoved(paneId, paramsRef.current.chatId, panel.id);
      if (api.panels.length === 0) {
        // The last tab closed: the panel collapses with it and the next toggle
        // opens a fresh New tab chooser (see toggleToolsPanel).
        collapseMiniDockIfEmpty(paneId, api);
        patchChatSidePanelState(paramsRef.current.workspaceId, paramsRef.current.chatId, { activeTool: undefined });
      }
      observeMiniDockSnapshot(paneId, api, paramsRef.current);
    });

    // Terminal cleanup lives in TerminalSession's React cleanup so it can
    // respect the user's pane-vs-workspace lifetime setting.
  }, [chatId, paneId, params, workspaceId]);

  // Cleanup on unmount: drop the api ref. Pane state stays in the renderer UI
  // store so remounts can restore. PTY teardown is handled at the outer dock level
  // when a pane is closed via `closeChatPanel`.
  React.useEffect(() => {
    // StrictMode double-invokes effects in dev: cleanup sets disposedRef, so
    // re-arm it here or every onDidRemovePanel listener registered in
    // handleReady would permanently early-return (the ref object persists
    // across the simulated remount).
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      const api = apiRef.current;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (api) {
        const current = paramsRef.current;
        try {
          patchChatSidePanelState(current.workspaceId, current.chatId, {
            miniDockState: lastLayoutRef.current,
          });
        } catch {
          // A parent may have disposed the nested grid before this cleanup.
        }
        reportMiniDockDetached(paneId, current);
      } else {
        reportMiniDockDetached(paneId, paramsRef.current);
      }
      setMiniDockApi(paneId, null);
      setWorkbenchMounted(paneId, null);
      syncOpenedChats();
    };
  }, [paneId]);

  // Full screen moves the workspace's chats into the tab strip; leaving it
  // puts them away. The conversation itself follows `chatInWorkbench`
  // (ConversationDockLayout), so the pane chat tab only has to exist while
  // it is true.
  const chatInWorkbench = useChatInWorkbench();
  React.useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    const current = paramsRef.current;
    setWorkbenchMounted(paneId, chatInWorkbench ? { workspaceId: current.workspaceId, chatId: current.chatId } : null);
    if (chatInWorkbench) {
      mountChatTabs(api, current);
    } else {
      unmountChatTabs(paneId, api);
    }
    syncOpenedChats();
  }, [chatInWorkbench, paneId]);

  // Propagate outer param changes into every inner panel. Chat switches remount
  // this component from ChatPanel so each chat restores its own side-panel
  // state, but workspace/session changes can still update params in place.
  const isFirstRunRef = useRef(true);
  React.useEffect(() => {
    if (isFirstRunRef.current) {
      isFirstRunRef.current = false;
      return;
    }
    const api = apiRef.current;
    if (!api) return;
    for (const panel of api.panels) {
      panel.api.updateParameters({
        ...panel.api.getParameters<PanelParams>(),
        ...params,
      });
    }
    observeMiniDockSnapshot(paneId, api, params);
  }, [params]);

  // ResizeObserver → dockApi.layout(...) so the mini-dock reflows when its
  // outer pane (and ultimately the sidebar) resizes. Same fix as ChatDock.
  React.useEffect(() => {
    const el = dockAreaRef.current;
    const api = apiRef.current;
    if (!el || !api) return;
    // Coalesce RO ticks into one layout per frame — see ChatDock for the
    // rationale. Without rAF gating the inner dock also re-layouts N times
    // per frame during a sash drag of the outer dock.
    let pendingFrame: number | null = null;
    let lastRect: DOMRectReadOnly | null = null;
    const ro = new ResizeObserver((entries) => {
      lastRect = entries[0]?.contentRect ?? lastRect;
      if (pendingFrame !== null) return;
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = null;
        if (!lastRect) return;
        api.layout(Math.round(lastRect.width), Math.round(lastRect.height));
        });
    });
    ro.observe(el);
    return () => {
      if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
      ro.disconnect();
    };
  }, [paneId]);

  return (
    <div className="cairnly-mini-dock relative grid h-full min-h-0 overflow-hidden bg-background"
      data-side-panel
      data-secondary-sidebar-view={sidebarView ?? 'none'}
      style={{ gridTemplateColumns: sidebarView ? `minmax(0, 1fr) min(${fileTreeWidth}px, 45%)` : 'minmax(0, 1fr)' }}>
      <div className="pointer-events-none absolute size-0 overflow-hidden" data-file-tree-tab-icon-sprite aria-hidden
        dangerouslySetInnerHTML={{ __html: FILE_TYPE_ICON_SPRITE }} />
      <div ref={dockAreaRef} className="min-h-0 min-w-0 overflow-hidden" data-side-panel-docks>
        <DockviewReact theme={CAIRNLY_THEME} components={COMPONENTS} defaultTabComponent={WorkbenchTab}
          prefixHeaderActionsComponent={WorkbenchStripStart}
          leftHeaderActionsComponent={WorkbenchGroupActions}
          rightHeaderActionsComponent={WorkbenchStripEnd} disableFloatingGroups
          disableTabsOverflowList onReady={handleReady} />
      </div>
      <SecondarySidebar workbenchApi={workbenchApi} paneId={paneId} workspaceId={workspaceId} chatId={chatId}
        view={sidebarView} selectedView={selectedView} onSelectView={setSelectedView}
        width={fileTreeWidth} onResize={resizeFileTree} onOpenFile={openFile} />
    </div>
  );
}

/**
 * One side panel contains a dockable workbench and an independent secondary sidebar.
 *
 * Memoized: ChatPanel passes only its ids, and it re-renders for its tab's
 * title and dockview's panel updates, none of which needs anything below to
 * render again. (New Chat passes a fresh `renderChatPanel`, so it re-renders
 * this as before.)
 */
export const ConversationMiniDock = React.memo(function ConversationMiniDock(props: MiniDockProps) {
  const { paneId, workspaceId, chatId, renderChatPanel } = props;
  return <ConversationDockLayout paneId={paneId} workspaceId={workspaceId} chatId={chatId}
    chat={renderChatPanel ? renderChatPanel({ paneId, workspaceId, chatId })
      : <ChatShell workspaceId={workspaceId} chatId={chatId} paneId={paneId} />}
    tools={<SecondaryNavigationProvider><ToolWorkbench paneId={paneId} workspaceId={workspaceId} chatId={chatId} /></SecondaryNavigationProvider>} />;
});
