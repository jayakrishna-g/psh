/**
 * App layout — sidebar + main area.
 *
 * Non-chat routes (Settings, Developer, Marketplace, etc.) render via
 * TanStack Router's `<Outlet />` inside `SidebarInset`. Chat routes reveal
 * the active Space's retained `ChatDock` instead — whose panels are
 * conversation panes, each owning its own nested mini-dock with chat +
 * terminal/git/browser tool tabs.
 */

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Outlet,
  useNavigate,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Sidebar } from "@/shell/Sidebar";
import { SidebarInset, SidebarProvider, useSidebar } from "@/ui/sidebar";
import {
  CommandPalette,
  requestCommandPaletteOpen,
} from "@/features/command-palette/components/CommandPalette";
import { forgetWorkspaceRecentChats } from "@/features/chat/state/recent-chats";
import { LoginPage } from "@/features/auth/components/LoginPage";
import { DesktopPetActivityBridge } from "@/features/desktop-pet/DesktopPetActivityBridge";
import { installDefaultCommands } from "@/features/command-palette/lib/default-commands";
import {
  useActiveWorkspaceId,
  useDisconnectedRemoteWorkspaceIds,
  useExperimentalFeature,
  useIsFullScreen,
  useRuntimeStatus,
  useRuntimeSetupProgress,
  useRuntimeUrl,
  useSshAvailable,
  useUser,
  useWorkspacePath,
  useWorkspaceRuntimeUrls,
} from "@/providers/host-state-provider";
import { desktopStreamRegistry } from "@/lib/desktop-stream-manager";
import { notificationBus } from "@/features/notifications/notification-bus";
// The socket layer moved to runtime-bindings; client-core no longer declares
// these, and the import only resolved while its built dist was still stale.
import type {
  SchedulerRunCompletedPayload,
  SchedulerTaskEventPayload,
} from "zod-runtime-bindings/socket";
import { updateChat, createChat, listChats } from "zod-runtime-bindings/api";
import { useWorkspaceRestore } from "@/features/workspace/hooks/use-workspace-restore";
import { useSpaceProjectActivation } from "@/features/spaces/use-space-project-activation";
import { useKeyboardShortcut } from "@/hooks/use-keyboard-shortcut";
import { useShortcut } from "@/features/settings/lib/shortcuts-store";
import {
  toggleActiveFiles,
  toggleActiveGit,
  toggleActiveTerminal,
  toggleActiveToolsPanel,
} from "@/chat-dock/dock-actions";
import { getElectronAPI, type WorkspaceSessionResult } from "@/lib/rpc";
import { queryKeys } from "@/lib/query-keys";
import { resolveWorkspaceRuntimeUrl } from "@/lib/workspace-runtime-url";
import {
  invalidateWorkspaceChatQueries,
  RemoteWorkspaceChatRefreshGate,
  type RemoteWorkspaceChatEndpoint,
} from "@/lib/workspace-chat-cache";
import { RuntimeLoadingState, WorkspaceSwitchingOverlay } from "@/ui/skeletons";
import { SpaceChatDocks } from "@/chat-dock/SpaceChatDocks";
import { FeatureTourGate } from "@/features/onboarding/components/FeatureTourGate";
import { useHostedChatNavigationStore } from "@/features/chat-mode/state/hosted-chat-navigation";
import { useChatModeEnabled } from "@/features/chat-mode/hooks/use-chat-mode-enabled";
import { useDefaults } from "@/features/settings/lib/defaults-store";
import { clearGitWorkspace, invalidateGitWorkspace } from "@/features/git/state/git-queries";
import { useActiveChatStore } from "@/state/active-chat-store";
import { useUnreadChatsStore } from "@/state/unread-chats-store";
import { useChatUiStore } from "@/chat-dock/chat-ui-store";
import { deleteChatWithUiCleanup } from "@/features/chat/delete-chat-with-cleanup";
import { settleWorktreePostCommitEffects } from "@/features/workspace/lib/worktree-dialog";
import { openAddProjectDialog, useAddProjectDialog } from "@/features/workspace/add-project-dialog-store";
import type {
  DeleteLocalWorkspaceRequest,
  DeleteLocalWorkspaceResult,
} from "@shared/workspace-types";
import type { WorkspaceEditPatch } from "@shared/workspace-appearance";
import {
  registerSidebarToggle,
  splitChatPanel,
  toggleSidebar,
  forgetWorkspaceWorkbench,
} from "@/chat-dock/dock-actions";
import { AppChromeThemeBridge } from "@/shell/AppChromeThemeBridge";
import { useActiveSpace } from "@/providers/space-provider";
import { ActiveSpaceConnectionNotice } from "@/features/spaces/components/SpaceConnectionNotice";
import { SpaceContentBoundary } from "@/features/spaces/components/SpaceContentBoundary";
import { resolveSpaceWorkspaceId } from "@shared/space-types";
import { settle } from "@/lib/settle";
import { ManagerFeatureBridge } from "@/features/manager/ManagerFeatureBridge";

/**
 * Routes that reveal the Space's ChatDock instead of rendering an `<Outlet />`.
 * `chat/new` is intentionally excluded — that's a one-shot page (workspace
 * picker + composer) that navigates to a chatId once the chat is created,
 * at which point the dock takes over.
 */
const CHAT_ROUTE_IDS = new Set(["/_app/workspace/$workspaceId/chat/$chatId"]);
// Where chats are on screen for the sidebar to light: a chat's panes, and a
// new chat's full-screen workbench, whose tabs are its project's chats.
const CONVERSATION_ROUTE_IDS = new Set([
  ...CHAT_ROUTE_IDS,
  "/_app/workspace/$workspaceId/chat/new",
]);
const MAX_ACTIVITY_CLEANUP_CHATS = 10_000;
const EMPTY_WORKSPACE_RUNTIME_URLS: Record<string, string | null> = {};

/** Native notification bodies are one line; keep the detail short. */
const NOTIFICATION_DETAIL_MAX = 220;

/**
 * Body line for a scheduled run's notification: what ran, on what schedule,
 * how long it took, and either the error or when it runs next. The title
 * alone ("Scheduled task finished") does not say which task.
 */
function schedulerRunDetail(data: SchedulerRunCompletedPayload): string | undefined {
  const parts: string[] = [];
  if (data.task_title) parts.push(data.task_title);
  if (data.schedule_summary) parts.push(data.schedule_summary);
  if (typeof data.duration_seconds === 'number') {
    parts.push(
      data.duration_seconds < 90
        ? `${data.duration_seconds.toFixed(1)}s`
        : `${Math.round(data.duration_seconds / 60)}m`,
    );
  }
  if (data.outcome === 'error' && data.error) {
    parts.push(data.auto_paused ? `Paused after repeated failures — ${data.error}` : data.error);
  } else if (data.next_run_at) {
    const next = new Date(data.next_run_at);
    if (!Number.isNaN(next.getTime())) parts.push(`next ${next.toLocaleString()}`);
  }
  const detail = parts.join(' · ');
  return detail ? detail.slice(0, NOTIFICATION_DETAIL_MAX) : undefined;
}

/** What changed, and where the task now stands. */
function schedulerTaskDetail(data: SchedulerTaskEventPayload): string | undefined {
  const what: Record<string, string> = {
    created: 'Scheduled',
    updated: 'Schedule updated',
    resumed: 'Resumed',
    paused: 'Paused',
    deleted: 'Deleted',
  };
  const parts = [data.task_title, data.reason ? what[data.reason] : undefined].filter(
    Boolean,
  ) as string[];
  if (data.schedule_summary && data.reason !== 'deleted') parts.push(data.schedule_summary);
  if (data.next_run_at && data.reason !== 'deleted' && data.reason !== 'paused') {
    const next = new Date(data.next_run_at);
    if (!Number.isNaN(next.getTime())) parts.push(`next ${next.toLocaleString()}`);
  }
  const detail = parts.join(' · ');
  return detail ? detail.slice(0, NOTIFICATION_DETAIL_MAX) : undefined;
}

function runtimeLoadingCopyFromSetupProgress(
  progress: { phase: string; message?: string | null } | null | undefined,
): { title: string | null; detail: string | null } {
  if (!progress || progress.phase === "idle") {
    return { title: null, detail: null };
  }

  const titleByPhase: Record<string, string> = {
    staging: "Staging runtime",
    warming: "Warming runtime",
    spawning: "Starting runtime",
    waiting_for_process: "Waiting for runtime process",
    checking_health: "Checking runtime health",
    checking_ready: "Finalizing runtime",
    ready: "Runtime ready",
    failed: "Runtime setup failed",
  };
  const title = titleByPhase[progress.phase] ?? null;
  return {
    title,
    detail:
      progress.message && progress.message !== title ? progress.message : null,
  };
}

export default function AppLayout() {
  const user = useUser();
  const runtimeStatus = useRuntimeStatus();
  const runtimeUrl = useRuntimeUrl();
  const workspaceRuntimeUrls = useWorkspaceRuntimeUrls();
  const activeWorkspaceId = useActiveWorkspaceId();
  const disconnectedRemoteWorkspaceIds = useDisconnectedRemoteWorkspaceIds();
  const workspacePath = useWorkspacePath();
  const runtimeSetupProgress = useRuntimeSetupProgress();
  const navigate = useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const isAuthenticated = Boolean(user);
  const sshAvailable = useSshAvailable();
  const managerThreadEnabled = useExperimentalFeature("manager_thread");
  const isFullScreen = useIsFullScreen();
  const defaults = useDefaults();
  const chatModeEnabled = useChatModeEnabled();
  const { activeSpace, spaces, runtimeUrl: activeSpaceRuntimeUrl, isReady: spacesReady } = useActiveSpace();
  const isHostedChatMode = chatModeEnabled && defaults.chatMode === "chat";
  const navigateHostedPath = useHostedChatNavigationStore(
    (state) => state.navigateHostedPath,
  );
  const highlightedWorkspaceId = useActiveChatStore(
    (state) => state.workspaceId,
  );
  const clearActiveChat = useActiveChatStore((state) => state.clear);

  // Main owns auth-driven navigation; this render-time guard prevents protected
  // surfaces from mounting during the state-patch -> navigate IPC handoff.
  const shouldShowLoginGate = !isAuthenticated && runtimeStatus === "ready";

  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isChatRoute = useRouterState({
    select: (s) =>
      s.matches.some((m) => CHAT_ROUTE_IDS.has(m.routeId as string)),
  });
  const showsConversations = useRouterState({
    select: (s) =>
      s.matches.some((m) => CONVERSATION_ROUTE_IDS.has(m.routeId as string)),
  });
  const runtimeLoadingCopy =
    runtimeLoadingCopyFromSetupProgress(runtimeSetupProgress);
  // Once signed in, machine recovery belongs to its Space. Keep retained pages
  // and docks mounted while the local supervisor restarts.
  const showRuntimeLoading = !isAuthenticated && (
    runtimeStatus === "starting" ||
    (runtimeStatus !== "ready" && runtimeStatus !== "error" && Boolean(workspacePath))
  );

  const [historyState, setHistoryState] = useState({
    canGoBack: false,
    canGoForward: false,
  });

  const activeWorkspaceIdFromUrl = useRouterState({
    select: (s) => {
      const chatMatch = s.matches.find(
        (m) => m.routeId === "/_app/workspace/$workspaceId/chat/$chatId",
      );
      const newChatMatch = s.matches.find(
        (m) => m.routeId === "/_app/workspace/$workspaceId/chat/new",
      );
      const p = (chatMatch?.params ?? newChatMatch?.params ?? {}) as {
        workspaceId?: string;
      };
      return p.workspaceId ?? null;
    },
  });
  const activeChatIdFromUrl = useRouterState({
    select: (s) => {
      const chatMatch = s.matches.find(
        (m) => m.routeId === "/_app/workspace/$workspaceId/chat/$chatId",
      );
      return (
        (chatMatch?.params as { chatId?: string } | undefined)?.chatId ?? null
      );
    },
  });

  useEffect(() => {
    const updateHistoryState = () => {
      const h = router.history;
      const loc = h.location;
      const index =
        (loc.state as { __TSR_index?: number } | null | undefined)
          ?.__TSR_index ?? 0;
      const length = h.length ?? 1;
      setHistoryState({
        canGoBack: index > 0,
        canGoForward: index < length - 1,
      });
    };
    updateHistoryState();
    return router.history.subscribe(updateHistoryState);
  }, [router.history]);

  const { canGoBack: _back, canGoForward: _forward } = historyState;
  void _back;
  void _forward;

  const [isWorkspaceSwitching, setIsWorkspaceSwitching] = useState(false);
  const remoteWorkspaceChatRefreshGate = useRef(
    new RemoteWorkspaceChatRefreshGate(),
  );
  const refreshRemoteWorkspaceChats = useCallback(
    (endpoint: RemoteWorkspaceChatEndpoint) => {
      if (!remoteWorkspaceChatRefreshGate.current.shouldRefresh(endpoint)) {
        return Promise.resolve();
      }
      return invalidateWorkspaceChatQueries(queryClient, endpoint.workspaceIds);
    },
    [queryClient],
  );
  const { data: remoteWorkspaces = [] } = useQuery({
    queryKey: queryKeys.remoteWorkspaces(),
    queryFn: () => getElectronAPI().listRemoteWorkspaces(),
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  // Mark `remoteWorkspaces` as read so the query's refetch keeps firing —
  // it stays here as a side-effect to keep the sidebar's connect/disconnect
  // affordances in sync. Direct consumers live in <Sidebar />.
  void remoteWorkspaces;

  useEffect(
    () =>
      getElectronAPI().onSshHostStateChanged((state) => {
        desktopStreamRegistry.updateHostEndpoint(state);
        const refreshes: Promise<unknown>[] = [
          queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.remoteWorkspaces(),
          }),
        ];
        if (
          state.status === "connected" &&
          state.runtimeUrl &&
          state.runtimeTransportToken
        ) {
          refreshes.push(
            refreshRemoteWorkspaceChats({
              hostId: state.hostId,
              runtimeUrl: state.runtimeUrl,
              generation: state.generation,
              workspaceIds: state.workspaceIds,
            }),
          );
        } else {
          remoteWorkspaceChatRefreshGate.current.reset(state.hostId);
        }
        void Promise.all(refreshes);
      }),
    [queryClient, refreshRemoteWorkspaceChats],
  );

  // The local app runtime remains connected independently from every remote
  // host. Logout is the only renderer event that clears the whole pool.
  useEffect(() => {
    if (!isAuthenticated) {
      remoteWorkspaceChatRefreshGate.current.clear();
      desktopStreamRegistry.disconnectAll();
      return;
    }
    desktopStreamRegistry.setLocalRuntimeUrl(runtimeUrl);
  }, [isAuthenticated, runtimeUrl]);

  useEffect(() => {
    return desktopStreamRegistry.onWorkspaceConfigChanged(() => {
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.installedSkillsAll(),
        }),
        queryClient.invalidateQueries({ queryKey: queryKeys.installedSkillRevisionsAll() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.mcpConfigAll() }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.mcpConfigGlobalAll(),
        }),
      ]);
    });
  }, [queryClient]);

  // The runtime named a chat from its first prompt: the lists showing it
  // (sidebar, palette, activity) refetch to take the new title.
  useEffect(() => {
    return desktopStreamRegistry.onChatTitleUpdated(() => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChatsAll() });
    });
  }, [queryClient]);

  // Scheduled-task runs: refresh the scheduler queries and raise a native
  // notification (deep-linking to the run's chat) when the task asked for it.
  useEffect(() => {
    return desktopStreamRegistry.onSchedulerRunCompleted((data) => {
      void queryClient.invalidateQueries({ queryKey: ['scheduler'] });
      // Desktop notifications are the task's own opt-in.
      if (data.notify_desktop === false || !data.workspace_id || !data.chat_id) return;
      notificationBus.publish({
        type: 'scheduler.run.completed',
        id: `scheduler:${data.task_id ?? 'task'}:${data.chat_id}`,
        occurredAt: Date.now(),
        workspaceId: data.workspace_id,
        chatId: data.chat_id,
        chatTitle: data.task_title ?? null,
        detail: schedulerRunDetail(data),
        // Passed through rather than reduced to a boolean: the wire type
        // has carried `interrupted` all along, and everything that was not
        // `error` used to become `success`.
        outcome: data.outcome === 'error' || data.outcome === 'interrupted'
          ? data.outcome
          : 'success',
      });
    });
  }, [queryClient]);

  // A scheduled run suspended on approval/elicitation: surface it like any
  // approval request, deep-linking to the suspended chat.
  useEffect(() => {
    return desktopStreamRegistry.onSchedulerRunInputRequired((data) => {
      void queryClient.invalidateQueries({ queryKey: ['scheduler'] });
      if (data.notify_desktop === false || !data.workspace_id || !data.chat_id) return;
      notificationBus.publish({
        type: 'approval.required',
        id: `scheduler-input:${data.task_id ?? 'task'}:${data.chat_id}`,
        occurredAt: Date.now(),
        workspaceId: data.workspace_id,
        chatId: data.chat_id,
        chatTitle: data.task_title ?? null,
        detail: [data.task_title, data.schedule_summary, 'Waiting for your answer']
          .filter(Boolean)
          .join(' · '),
      });
    });
  }, [queryClient]);

  // Task lifecycle outside a run: created, edited, resumed, paused, deleted.
  // These have no chat to open, so the notification routes to the task list.
  // Run starts are excluded — a short-interval task would notify constantly.
  useEffect(() => {
    return desktopStreamRegistry.onSchedulerTaskEvent((data) => {
      void queryClient.invalidateQueries({ queryKey: ['scheduler'] });
      if (data.notify_desktop === false || data.kind === 'started') return;
      if (!data.workspace_id || !data.task_id) return;
      notificationBus.publish({
        type: 'scheduler.task',
        kind: data.kind === 'cancelled' ? 'cancelled' : 'scheduled',
        // The reason is part of the identity: pausing then resuming a task
        // should notify twice, not dedupe into one.
        id: `scheduler-task:${data.task_id}:${data.reason ?? data.kind}`,
        occurredAt: Date.now(),
        workspaceId: data.workspace_id,
        chatId: null,
        chatTitle: data.task_title ?? null,
        detail: schedulerTaskDetail(data),
      });
    });
  }, [queryClient]);

  // Focus/navigation is the only automatic workspace activation source.
  // Mounted background panes hydrate only after their host already has an
  // endpoint; they never call into this path themselves.
  const onProjectActivated = useCallback((session: WorkspaceSessionResult | null) => {
    const requestedWorkspaceId = activeWorkspaceIdFromUrl;
    if (!session || !requestedWorkspaceId) return;
    desktopStreamRegistry.updateWorkspaceSession(session);
    const refreshes: Promise<unknown>[] = [
      queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() }),
    ];
    if (session.kind === "ssh" && session.hostId && session.runtimeUrl && session.runtimeTransportToken) {
      refreshes.push(refreshRemoteWorkspaceChats({
        hostId: session.hostId,
        runtimeUrl: session.runtimeUrl,
        generation: session.generation,
        workspaceIds: session.workspaceIds,
      }));
    } else if (session.kind === "ssh" && session.hostId) {
      remoteWorkspaceChatRefreshGate.current.reset(session.hostId);
    } else {
      refreshes.push(invalidateWorkspaceChatQueries(queryClient, session.workspaceIds));
    }
    void Promise.all(refreshes);
    if (session.workspaceId === requestedWorkspaceId) return;
    if (activeChatIdFromUrl) {
      void navigate({
        to: "/workspace/$workspaceId/chat/$chatId",
        params: { workspaceId: session.workspaceId, chatId: activeChatIdFromUrl },
        replace: true,
      });
    } else {
      void navigate({
        to: "/workspace/$workspaceId/chat/new",
        params: { workspaceId: session.workspaceId },
        replace: true,
      });
    }
  }, [
    activeChatIdFromUrl,
    activeWorkspaceIdFromUrl,
    navigate,
    queryClient,
    refreshRemoteWorkspaceChats,
  ]);
  const onProjectActivationError = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() });
  }, [queryClient]);
  // Focus/navigation is the only automatic project activation source. Retained
  // background panes do not participate; Space selection owns connection setup.
  useSpaceProjectActivation(activeWorkspaceIdFromUrl, {
    enabled: isAuthenticated,
    onActivated: onProjectActivated,
    onError: onProjectActivationError,
  });

  // Restore workspace on mount
  useWorkspaceRestore();

  useEffect(() => {
    if (disconnectedRemoteWorkspaceIds.length === 0) return;
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() }),
    ]);
  }, [disconnectedRemoteWorkspaceIds, queryClient]);

  // ── Handlers ──

  const handleSelectFolder = useCallback(
    async (path: string) => {
      if (!isAuthenticated) {
        navigate({ to: "/login" });
        return;
      }
      setIsWorkspaceSwitching(true);
      const settled = await settle(async () => {
        const result = await getElectronAPI().initWorkspace(path, null, { restoreArchived: true });
        await queryClient.invalidateQueries({
          queryKey: queryKeys.workspaces(),
        });
        navigate({
          to: "/workspace/$workspaceId/chat/new",
          params: { workspaceId: result.workspaceId },
        });
      });
      setIsWorkspaceSwitching(false);
      if (!settled.ok) throw settled.error;
    },
    [isAuthenticated, navigate, queryClient],
  );

  const handleAddWorkspace = useCallback(() => {
    openAddProjectDialog();
  }, []);

  const handleNewChat = useCallback(() => {
    if (!isAuthenticated) {
      navigate({ to: "/login" });
      return;
    }
    if (!spacesReady) return;
    const workspaceId = resolveSpaceWorkspaceId(activeSpace, highlightedWorkspaceId, activeWorkspaceId);
    if (workspaceId) {
      navigate({
        to: "/workspace/$workspaceId/chat/new",
        params: { workspaceId },
      });
      return;
    }
    navigate({ to: "/workspace" });
  }, [activeSpace, activeWorkspaceId, highlightedWorkspaceId, isAuthenticated, navigate, spacesReady]);

  useEffect(() => {
    if (!isHostedChatMode) return;
    if (pathname.startsWith("/workspace")) return;
    handleNewChat();
  }, [handleNewChat, isHostedChatMode, pathname]);

  const handleGlobalNewChat = useCallback(() => {
    if (isHostedChatMode) {
      navigateHostedPath("/chat/new");
      return;
    }
    handleNewChat();
  }, [handleNewChat, isHostedChatMode, navigateHostedPath]);

  const handleOpenProfile = useCallback(() => {
    navigate({ to: "/settings", search: { section: "account" } });
  }, [navigate]);

  const handleNewChatInWorkspace = useCallback(
    (workspaceId: string) => {
      if (!isAuthenticated) {
        navigate({ to: "/login" });
        return;
      }
      navigate({
        to: "/workspace/$workspaceId/chat/new",
        params: { workspaceId },
      });
    },
    [isAuthenticated, navigate],
  );

  const handleOpenChat = useCallback(
    (workspaceId: string, chatId: string) => {
      if (!isAuthenticated) {
        navigate({ to: "/login" });
        return;
      }
      navigate({
        to: "/workspace/$workspaceId/chat/$chatId",
        params: { workspaceId, chatId },
      });
    },
    [isAuthenticated, navigate],
  );

  // Sidebar context-menu "Open in split pane" — bypasses URL navigation
  // (which would replace the active pane) and asks the dock to spawn a new
  // pane directly. The new pane's focus then drives the URL via
  // `useFocusedChatUrlSync`.
  const handleOpenChatInSplit = useCallback(
    (workspaceId: string, chatId: string) => {
      if (!isAuthenticated) {
        navigate({ to: "/login" });
        return;
      }
      // Make sure we're on a chat route so the Space's dock is visible.
      if (!isChatRoute) {
        navigate({
          to: "/workspace/$workspaceId/chat/$chatId",
          params: { workspaceId, chatId },
        });
        return;
      }
      splitChatPanel(workspaceId, chatId);
    },
    [isAuthenticated, isChatRoute, navigate],
  );

  const getRuntimeUrlForWorkspace = useCallback(
    (workspaceId: string): string | null => {
      return resolveWorkspaceRuntimeUrl({
        workspaceId,
        appRuntimeUrl: runtimeUrl,
        workspaceRuntimeUrls,
      });
    },
    [runtimeUrl, workspaceRuntimeUrls],
  );

  const handleRenameChat = useCallback(
    async (workspaceId: string, chatId: string, title: string) => {
      const url = getRuntimeUrlForWorkspace(workspaceId);
      if (!url) return;
      await updateChat(url, workspaceId, chatId, { title });
      await queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceChatsAll(),
      });
    },
    [getRuntimeUrlForWorkspace, queryClient],
  );

  const handlePinChat = useCallback(
    async (workspaceId: string, chatId: string, pinned: boolean) => {
      const url = getRuntimeUrlForWorkspace(workspaceId);
      if (!url) return;
      await updateChat(url, workspaceId, chatId, { isPinned: pinned });
      await queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceChatsAll(),
      });
    },
    [getRuntimeUrlForWorkspace, queryClient],
  );

  const handleSetChatDone = useCallback(
    async (workspaceId: string, chatId: string, done: boolean) => {
      const url = getRuntimeUrlForWorkspace(workspaceId);
      if (!url) return;
      await updateChat(url, workspaceId, chatId, { done });
      await queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceChatsAll(),
      });
    },
    [getRuntimeUrlForWorkspace, queryClient],
  );

  const handleArchiveChat = useCallback(
    async (workspaceId: string, chatId: string) => {
      const url = getRuntimeUrlForWorkspace(workspaceId);
      if (!url) return;
      await deleteChatWithUiCleanup(url, workspaceId, chatId);
      await queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceChatsAll(),
      });
      if (activeWorkspaceId === workspaceId) {
        navigate({
          to: "/workspace/$workspaceId/chat/new",
          params: { workspaceId },
        });
      }
    },
    [activeWorkspaceId, getRuntimeUrlForWorkspace, navigate, queryClient],
  );

  const handleEditWorkspace = useCallback(
    async (workspaceId: string, patch: WorkspaceEditPatch) => {
      await getElectronAPI().updateLocalWorkspace(workspaceId, patch);
      await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() });
    },
    [queryClient],
  );

  const resolveWorkspaceRemovalChatIds = useCallback(
    async (workspaceId: string): Promise<string[]> => {
      const hasLegacyWorkspaceActivities = Object.values(
        useUnreadChatsStore.getState().activities,
      ).some((activity) => activity.workspaceId === null);
      if (!hasLegacyWorkspaceActivities) return [];

      const workspaceRuntimeUrl = getRuntimeUrlForWorkspace(workspaceId);
      if (!workspaceRuntimeUrl) return [];

      try {
        const chats = await listChats(workspaceRuntimeUrl, workspaceId, {
          limit: MAX_ACTIVITY_CLEANUP_CHATS,
        });
        return chats.map((chat) => chat.chat_id);
      } catch (error) {
        console.warn(
          "[notifications] could not resolve legacy activity during workspace removal",
          error,
        );
        return [];
      }
    },
    [getRuntimeUrlForWorkspace],
  );

  const handleWorkspaceRemoved = useCallback(
    async (workspaceId: string, workspaceChatIds: string[] = []) => {
      const removedWorkspaceWasActive =
        activeWorkspaceId === workspaceId ||
        activeWorkspaceIdFromUrl === workspaceId;

      await settleWorktreePostCommitEffects(
        [
          {
            label: "clearing workspace chat UI state",
            run: () =>
              useChatUiStore
                .getState()
                .removeWorkspaceScopedUiState(workspaceId),
          },
          {
            label: "clearing workspace notification activity",
            run: () =>
              useUnreadChatsStore
                .getState()
                .removeWorkspace(workspaceId, workspaceChatIds),
          },
          {
            label: "clearing workspace Git cache",
            run: () =>
              clearGitWorkspace(queryClient, workspaceId),
          },
          {
            label: "closing workspace chat tabs",
            run: () => forgetWorkspaceWorkbench(workspaceId),
          },
          {
            label: "forgetting workspace recent chats",
            run: () => forgetWorkspaceRecentChats(workspaceId),
          },
          ...(removedWorkspaceWasActive
            ? [
                {
                  label: "clearing active chat",
                  run: () => clearActiveChat(),
                },
                {
                  label: "leaving removed workspace route",
                  run: () => navigate({ to: "/workspace" }),
                },
              ]
            : []),
          {
            label: "refreshing workspace list",
            run: () =>
              queryClient.invalidateQueries({
                queryKey: queryKeys.workspaces(),
              }),
          },
          {
            label: "refreshing workspace chats",
            run: () =>
              queryClient.invalidateQueries({
                queryKey: queryKeys.workspaceChatsAll(),
              }),
          },
          {
            label: "refreshing recycle bin",
            run: () =>
              queryClient.invalidateQueries({
                queryKey: queryKeys.recycleBin(),
              }),
          },
        ],
        (label, error) => {
          console.warn(
            `[workspace-removal] ${label} failed after successful removal`,
            error,
          );
        },
      );
    },
    [
      activeWorkspaceId,
      activeWorkspaceIdFromUrl,
      clearActiveChat,
      navigate,
      queryClient,
    ],
  );

  const handleDeleteWorkspace = useCallback(
    async (
      workspaceId: string,
      request?: DeleteLocalWorkspaceRequest,
    ): Promise<DeleteLocalWorkspaceResult> => {
      const result = await getElectronAPI().deleteLocalWorkspace(
        workspaceId,
        request,
      );
      if (result.status === "requires_confirmation") return result;
      const workspaceChatIds =
        await resolveWorkspaceRemovalChatIds(workspaceId);
      await handleWorkspaceRemoved(workspaceId, workspaceChatIds);
      return result;
    },
    [handleWorkspaceRemoved, resolveWorkspaceRemovalChatIds],
  );

  const handleForkChat = useCallback(
    async (workspaceId: string) => {
      const session = await getElectronAPI().getWorkspaceSession(workspaceId);
      desktopStreamRegistry.updateWorkspaceSession(session);
      const url = session.runtimeUrl;
      if (!url) return;
      const chat = await createChat(url, workspaceId, {
        composerPreferences: {
          mode: null,
          llm_id: null,
          extra_tool_server_ids: [],
          disabled_mcp_server_ids: [],
        },
        cwd: url,
      });
      await queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceChatsAll(),
      });
      navigate({
        to: "/workspace/$workspaceId/chat/$chatId",
        params: { workspaceId, chatId: chat.chat_id },
      });
    },
    [navigate, queryClient],
  );

  // ── Page title / runtime gating ──

  const pageTitle = useMemo<string | null>(() => {
    if (pathname.startsWith("/settings")) return "Settings";
    if (pathname.startsWith("/marketplace")) return "Marketplace";
    if (pathname.startsWith("/bots")) return "Bots";
    if (pathname.startsWith("/developer")) return "Developer";
    if (pathname.startsWith("/mr-hub")) return "MR Hub";
    if (pathname.startsWith("/scheduled-tasks")) return "Scheduled Tasks";
    return null;
  }, [pathname]);
  void pageTitle;

  // Register default command-palette commands.
  useEffect(() => {
    const dispose = installDefaultCommands({
      navigate,
      toggleSidebar: () => toggleSidebar(),
    });
    return dispose;
  }, [navigate]);

  if (shouldShowLoginGate) {
    return <LoginPage />;
  }

  return (
    <SidebarProvider defaultOpen>
      <ManagerFeatureBridge />
      <AppChromeThemeBridge />
      {!isHostedChatMode && (
      <Sidebar
        chatModeEnabled={chatModeEnabled}
        runtimeUrl={isAuthenticated ? activeSpaceRuntimeUrl : null}
        workspaceRuntimeUrls={
          isAuthenticated
            ? workspaceRuntimeUrls
            : EMPTY_WORKSPACE_RUNTIME_URLS
        }
        isAuthenticated={isAuthenticated}
        isChatRoute={showsConversations}
        onSelectFolder={handleSelectFolder}
        onAddWorkspace={handleAddWorkspace}
        onOpenSearch={requestCommandPaletteOpen}
        onNewChat={handleNewChat}
        onNewChatInWorkspace={handleNewChatInWorkspace}
        onOpenChat={handleOpenChat}
        onOpenChatInSplit={handleOpenChatInSplit}
        onRenameChat={handleRenameChat}
        onPinChat={handlePinChat}
        onSetChatDone={handleSetChatDone}
        onArchiveChat={handleArchiveChat}
        onForkChat={handleForkChat}
        onEditWorkspace={handleEditWorkspace}
        onDeleteWorkspace={handleDeleteWorkspace}
        userName={
          user?.display_name ?? user?.name ?? user?.username ?? user?.email
        }
        userEmail={user?.email}
        userAvatarUrl={user?.avatar_url}
        runtimeStatus={runtimeStatus}
        onOpenProfile={handleOpenProfile}
        onOpenSettings={() => navigate({ to: "/settings" })}
        onOpenArtifacts={() => navigate({ to: "/artifacts" })}
        onOpenMarketplace={() => navigate({ to: "/marketplace" })}
        onOpenBots={() => navigate({ to: "/bots" })}
        onOpenManager={managerThreadEnabled ? () => navigate({ to: "/manager" }) : undefined}
        onOpenMrHub={() => navigate({ to: "/mr-hub" })}
        onOpenScheduledTasks={() => navigate({ to: "/scheduled-tasks" })}
        sshAvailable={sshAvailable}
        isFullScreen={isFullScreen}
      />
      )}
      <SidebarInset className="zod-work-canvas overflow-hidden in-[.custom-titlebar-shell]:mt-0!">
        <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-transparent">
          {/* Settings gates only machine-owned sections so account and
              app preferences stay reachable if the Space inventory fails. */}
          <SpaceContentBoundary bypass={!isAuthenticated || pathname === "/settings"}>
          {isAuthenticated && !isChatRoute && (
            <ActiveSpaceConnectionNotice />
          )}
          {isAuthenticated && (
            <SpaceChatDocks key={user!.id} spaces={spaces} activeSpaceId={activeSpace.id}
              visible={isChatRoute && !showRuntimeLoading} />
          )}
          {showRuntimeLoading ? (
            <RuntimeLoadingState
              status={runtimeStatus}
              messageOverride={runtimeLoadingCopy.title}
              detail={runtimeLoadingCopy.detail}
            />
          ) : !isChatRoute ? <Outlet /> : null}

          {isAuthenticated && !isWorkspaceSwitching && <DesktopPetActivityBridge workspaceId={activeWorkspaceId} />}
          {isWorkspaceSwitching && <WorkspaceSwitchingOverlay />}
          </SpaceContentBoundary>
        </div>
      </SidebarInset>
      <CommandPalette />
      <DeferredAddProjectDialog />
      <SidebarToggleBridge />
      <FeatureTourGate />
      <GlobalShortcuts
        onNewChat={handleGlobalNewChat}
        onOpenDeveloper={() => navigate({ to: "/developer" })}
      />
    </SidebarProvider>
  );
}

// Lazy: the dialog carries the local, SSH and GitLab add flows (file trees,
// remote browsers), none of which the app needs until a project is added.
const AddProjectDialog = lazy(() =>
  import("@/features/workspace/components/AddProjectDialog").then((module) => ({ default: module.AddProjectDialog })),
);

/**
 * Mounts the Add project dialog the first time it opens, and keeps it from
 * then on, so its closing animation and later openings behave as they did
 * when it was mounted with the layout. Whether it is open, and on which step,
 * lives in the dialog store, so mounting it late loses nothing.
 */
function DeferredAddProjectDialog() {
  const open = useAddProjectDialog((state) => state.open);
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  if (!mounted) return null;
  return (
    <Suspense fallback={null}>
      <AddProjectDialog />
    </Suspense>
  );
}

/**
 * Registers the shadcn sidebar's toggle with chat-dock's sidebar bridge so
 * callers outside SidebarProvider (command palette, global shortcuts) can
 * trigger it via `toggleSidebar()`.
 */
function SidebarToggleBridge() {
  const { toggleSidebar: shadcnToggle } = useSidebar();
  useEffect(() => {
    registerSidebarToggle(shadcnToggle);
    return () => registerSidebarToggle(null);
  }, [shadcnToggle]);
  return null;
}

/**
 * User-configurable global shortcuts. Lives inside SidebarProvider so it can
 * read the current sidebar toggler via the bridge.
 */
function GlobalShortcuts({
  onNewChat,
  onOpenDeveloper,
}: {
  onNewChat: () => void;
  onOpenDeveloper: () => void;
}) {
  const router = useRouter();
  const goBack = useCallback(() => router.history.back(), [router]);
  const goForward = useCallback(() => router.history.forward(), [router]);
  useShortcut("sidebar.toggle", toggleSidebar);
  useShortcut("chat.new", onNewChat);
  useShortcut("terminal.toggle", toggleActiveTerminal);
  useShortcut("git.toggle", toggleActiveGit);
  useShortcut("files.toggle", toggleActiveFiles);
  useShortcut("dock.toggle", toggleActiveToolsPanel);
  useShortcut("history.back", goBack);
  useShortcut("history.forward", goForward);
  // Developer page keeps its classic Cmd+Shift+D outside the user store.
  useKeyboardShortcut("d", onOpenDeveloper, { meta: true, shift: true });
  return null;
}
