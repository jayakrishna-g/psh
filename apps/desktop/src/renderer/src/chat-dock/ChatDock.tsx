import React, { useCallback, useLayoutEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PlusIcon } from 'lucide-react';
import { useNavigate } from '@tanstack/react-router';
import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type DockviewTheme,
  type IDockviewHeaderActionsProps,
} from 'dockview';
import 'dockview/dist/styles/dockview.css';
import { Button } from '@/ui/button';
import { ChatPanel } from './ChatPanel';
import {
  bindPaneStatesToDock,
  getAllPaneStates,
  newPaneId,
  removePaneState,
  setPaneState,
} from './conversation-pane-state-store';
import { removeEmptyDockGroups } from './dock-layout-guards';
import { observeRootDockSnapshot } from './surface-observation-reporter';
import {
  destroyPaneBrowsers,
  getChatDockApi,
  setMiniDockApi,
  setMiniDockHost,
  setSecondarySidebar,
  syncOpenedChats,
} from './dock-actions';
import { registerRootDock, updateRootDock } from './root-dock-registry';
import { ConversationSurfaceVisibility } from './conversation-visibility';
import { useFocusedChatUrlSync } from './use-focused-chat-url-sync';
import { useActiveWorkspaceId } from '@/providers/host-state-provider';
import { useActiveChatStore } from '@/state/active-chat-store';
import {
  readChatDragPayload,
  scratchpadDropKind,
} from '@/features/chat/scratchpad/drag-and-drop';

const CAIRNLY_THEME: DockviewTheme = { name: 'cairnly', className: 'cairnly-chat-dock', gap: 8 };

const COMPONENTS = {
  'chat-pane': ChatPanel,
};

/**
 * "+" action rendered on the right side of the dockview group header. Opens
 * a new chat in the active workspace (same flow as the sidebar's New chat
 * button). Falls back to the workspace picker if no workspace is active.
 */
function NewChatAction(_props: IDockviewHeaderActionsProps) {
  const { t } = useTranslation('chat');
  const navigate = useNavigate();
  const activeWorkspaceId = useActiveWorkspaceId();
  const handleNewChat = useCallback(() => {
    if (activeWorkspaceId) {
      navigate({
        to: '/workspace/$workspaceId/chat/new',
        params: { workspaceId: activeWorkspaceId },
      });
    } else {
      navigate({ to: '/workspace' });
    }
  }, [activeWorkspaceId, navigate]);

  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-7 w-7"
      onClick={handleNewChat}
      title={t('new_chat_title')}
    >
      <PlusIcon className="h-3.5 w-3.5" />
    </Button>
  );
}

/**
 * One Space's outer dock. The account-scoped owner retains it across routes;
 * hiding it never disposes panes, streams, terminals or native browser tabs.
 * Layout is live-session only, not restored from disk.
 *
 * On pane close, terminal cleanup is handled by TerminalSession so it can
 * honor pane/workspace lifetime; pane state is removed and the mini-dock's
 * api ref is dropped.
 */
export function ChatDock({ spaceId, visible, workspaceIds }: {
  spaceId: string;
  visible: boolean;
  workspaceIds: readonly string[];
}) {
  const [api, setApi] = useState<DockviewApi | null>(null);
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const cleanupTimerRef = React.useRef<number | null>(null);
  const releasePaneStatesRef = React.useRef<(() => void) | null>(null);
  const workspaceIdsRef = React.useRef(workspaceIds);
  useLayoutEffect(() => {
    workspaceIdsRef.current = workspaceIds;
  });

  React.useLayoutEffect(() => {
    if (!api) return;
    const unregister = registerRootDock(api);
    // Dockview may dispose its panels before passive React cleanup runs.
    const paneIds = new Set(api.panels.map(panel => panel.id));
    const added = api.onDidAddPanel(panel => paneIds.add(panel.id));
    const removed = api.onDidRemovePanel(panel => paneIds.delete(panel.id));
    return () => {
      const wasActive = getChatDockApi() === api;
      unregister();
      added.dispose();
      removed.dispose();
      releasePaneStatesRef.current?.();
      releasePaneStatesRef.current = null;
      for (const id of paneIds) {
        destroyPaneBrowsers(id);
        setMiniDockApi(id, null);
        setMiniDockHost(id, null);
        setSecondarySidebar(id, null);
        removePaneState(id);
      }
      if (cleanupTimerRef.current !== null) window.clearTimeout(cleanupTimerRef.current);
      if (wasActive) useActiveChatStore.getState().setActive(null, null);
      syncOpenedChats();
      observeRootDockSnapshot();
    };
  }, [api]);

  React.useLayoutEffect(() => {
    if (!api) return;
    const wasActive = getChatDockApi() === api;
    updateRootDock(api, workspaceIds, visible);
    if (wasActive && !getChatDockApi()) useActiveChatStore.getState().setActive(null, null);
    // Project removal ends its pane lifetimes, even in an inactive Space.
    for (const panel of [...api.panels]) {
      if (!workspaceIds.includes(panel.params?.workspaceId)) api.removePanel(panel);
    }
    syncOpenedChats();
    observeRootDockSnapshot();
  }, [api, visible, workspaceIds]);

  useFocusedChatUrlSync(api, visible, workspaceIds);

  // ResizeObserver → dockApi.layout(...). Dockview's internal measurement
  // doesn't always pick up parent resizes triggered by CSS variable changes
  // (which is how the shadcn sidebar collapses — `--sidebar-width` flips,
  // CSS-grid reflows, but dockview's content layer keeps its old size).
  // This explicit hook keeps the dock in sync with the container.
  //
  // Kept synchronous (no rAF coalescing). The outer dock's RO doesn't fire
  // on sash drags — only on window resize and sidebar collapse/reopen, both
  // of which need the FINAL rect applied immediately. Deferring to rAF can
  // drop the settling layout when a CSS transition ends, leaving the dock
  // sized for an intermediate animation frame and the content overflows.
  React.useEffect(() => {
    const el = containerRef.current;
    if (!el || !api) return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      api.layout(Math.round(rect.width), Math.round(rect.height));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [api]);

  const handleReady = useCallback((event: DockviewReadyEvent) => {
    const dockApi = event.api;
    setApi(dockApi);
    // This dock's panes are its own; their states go when it does.
    releasePaneStatesRef.current?.();
    releasePaneStatesRef.current = bindPaneStatesToDock(dockApi);

    // Fresh dock — leave empty. The url-sync effect opens the panel for the
    // current chat URL. Side-by-side chats are a live-session layout only and
    // are never restored from persisted outer dock state.

    // Hide every group's header — each chat pane sits in its own group with
    // exactly one tab, so the dockview tab strip is redundant. The chat title,
    // close button, and chat actions live in the per-pane ChatPanelHeader
    // inside the panel content instead.
    dockApi.onDidAddGroup((group) => {
      group.header.hidden = true;
    });
    for (const group of dockApi.groups) {
      group.header.hidden = true;
    }

    // Clean up any empty dockview groups, but do not persist the outer chat
    // dock. Per-chat side-panel layout is persisted by ConversationMiniDock.
    dockApi.onDidLayoutChange(() => {
      if (cleanupTimerRef.current !== null) window.clearTimeout(cleanupTimerRef.current);
      cleanupTimerRef.current = window.setTimeout(() => {
        removeEmptyDockGroups(dockApi);
        cleanupTimerRef.current = null;
      }, 150);
      // Report which panes still exist. Native browser views are keyed by pane
      // and survive their mini-dock unmounting (a chat switch must not close a
      // background chat's tabs), so nothing else can tell the main process that
      // a pane is gone for good — e.g. panes dropped by a renderer reload, or
      // one whose close event was missed. Without this their views stay alive,
      // invisible, until the app quits.
      observeRootDockSnapshot();
    });

    // Pane close → drop state, drop mini-dock api, destroy the pane's browsers.
    //
    // Inner panels do NOT get a removal event here: disposing the mini-dock
    // calls `panel.dispose()` on each panel rather than removing it, and
    // dockview tears its emitters down first regardless — so the mini-dock's
    // own `onDidRemovePanel` never fires for a closing pane. Surfaces that hold
    // process-backed resources therefore cannot rely on it. Terminals are safe
    // because `TerminalSession` kills/detaches its PTY from a React unmount
    // cleanup; native browser views are destroyed explicitly, per pane.
    dockApi.onDidRemovePanel((panel) => {
      const paneId = panel.id;
      destroyPaneBrowsers(paneId);
      setMiniDockApi(paneId, null);
      setMiniDockHost(paneId, null);
      setSecondarySidebar(paneId, null);
      removePaneState(paneId);
      syncOpenedChats();
    });

    // External drop: chats dragged out of the sidebar become new panes.
    dockApi.onUnhandledDragOverEvent((e) => {
      const dataTransfer = e.nativeEvent.dataTransfer;
      if (dataTransfer && scratchpadDropKind(dataTransfer) === 'conversation') {
        e.accept();
      }
    });
    dockApi.onDidDrop((event) => {
      const dataTransfer = event.nativeEvent.dataTransfer;
      if (!dataTransfer) return;
      const payload = readChatDragPayload(dataTransfer);
      if (!payload) return;
      const { workspaceId, chatId } = payload;
      if (!workspaceIdsRef.current.includes(workspaceId)) return;

      // If the chat is already open in some pane, just focus that pane —
      // dragging the same chat onto the dock shouldn't spawn duplicates.
      const states = getAllPaneStates();
      for (const [existingPaneId, state] of Object.entries(states)) {
        if (
          state.workspaceId === workspaceId
          && state.chatId === chatId
          && dockApi.getPanel(existingPaneId)
        ) {
          dockApi.getPanel(existingPaneId)?.api.setActive();
          return;
        }
      }

      // Map dockview's drop-position indicator to an addPanel direction.
      // We never tab chats together — center drops are coerced to a right
      // split so each chat stays in its own group.
      const dropPosition = (event as { position?: string }).position;
      let direction: 'left' | 'right' | 'above' | 'below';
      switch (dropPosition) {
        case 'left': direction = 'left'; break;
        case 'top': direction = 'above'; break;
        case 'bottom': direction = 'below'; break;
        case 'right':
        case 'center':
        default:
          direction = 'right';
      }

      const paneId = newPaneId();
      setPaneState(paneId, { workspaceId, chatId });
      dockApi.addPanel({
        id: paneId,
        component: 'chat-pane',
        params: { paneId, workspaceId, chatId },
        position: event.group
          ? { referenceGroup: event.group, direction }
          : undefined,
      });
      dockApi.getPanel(paneId)?.api.setActive();
      syncOpenedChats();
    });
  }, []);

  return (
    <ConversationSurfaceVisibility visible={visible}>
      <div ref={containerRef} data-space-dock={spaceId} aria-hidden={!visible}
        inert={!visible}
        style={{ display: visible ? undefined : 'none' }}
        className="relative flex h-full min-h-0 flex-1 flex-col bg-background">
        <DockviewReact
          theme={CAIRNLY_THEME}
          components={COMPONENTS}
          rightHeaderActionsComponent={NewChatAction}
          onReady={handleReady}
        />
      </div>
    </ConversationSurfaceVisibility>
  );
}
