import { fetchGitlabStatus } from "@/features/mr-hub/api";
import GitlabBrand from "@thesvg/react/gitlab";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  CheckIcon,
  ChevronDownIcon,
  FolderOpenIcon,
  PanelRightIcon,
  SearchIcon,
  SparklesIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query";
import { Button } from "@/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/ui/alert";
import { Checkbox } from "@/ui/checkbox";
import { Input } from "@/ui/input";
import { ChatInputComposer, type ComposerFillRequest } from "./chat-input-composer";
import { useElementHeight } from "@/hooks/use-element-height";
import type { ScratchComposerSubmission } from "../scratchpad/composer-scratchpad";
import { deriveNewChatTitle } from "../scratchpad/new-chat-title";
import {
  NewChatSubmissionSession,
  type NewChatSubmissionPayload,
} from "./new-chat-submission";
import { ComposerGitIsland } from "./chat-shell/composer-git-island";
import { RunContextStrip } from "./chat-shell/run-context-strip";
import { OpenInMenu } from "./chat-shell/open-in-menu";
import { SidebarReopenControl } from "@/shell/SidebarReopenControl";
import { ChatWebview } from "@/features/chat-mode/components/ChatWebview";
import { CairnlyCloudGate } from "@/features/auth/components/CairnlyCloudSection";
import { useChatModeEnabled } from "@/features/chat-mode/hooks/use-chat-mode-enabled";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { useShortcutLabel } from "@/features/settings/lib/shortcuts-store";
import {
  getHostStateSnapshot,
  useActiveWorkspaceId,
  useRuntimeUrl,
  useUser,
  useChat,
  useWebClientUrl,
} from "@/providers/host-state-provider";
import { useActiveSpace } from "@/providers/space-provider";
import { SpaceSwitcher } from "@/features/spaces/components/SpaceSwitcher";
import { useSpaceActionOwner } from "@/features/spaces/use-space-action-owner";
import { useWorkspaces } from "@/features/workspace/hooks/use-workspaces";
import { NewChatScheduledTasks } from "@/features/scheduled-tasks/components/NewChatScheduledTasks";
import { useWorkspaceChats } from "@/features/workspace/hooks/use-workspace-chats";
import { useWorkspaceTemplates, type WorkspaceStarterPack } from "@/features/workspace/hooks/use-workspace-templates";
import { openAddProjectDialog } from "@/features/workspace/add-project-dialog-store";
import { WorkspaceIcon } from "@/features/workspace/components/WorkspaceIcon";
import { getElectronAPI } from "@/lib/rpc";
import { createChat, updateChat } from "cairnly-runtime-bindings/api";
import type { ChatSummary, ComposerPreferences } from "cairnly-runtime-bindings/types";
import { queryKeys } from "@/lib/query-keys";
import {
  useDefaults,
  defaultsManager,
  newChatComposerPreferences,
} from "@/features/settings/lib/defaults-store";
import { desktopStreamManager } from "@/lib/desktop-stream-manager";
import {
  isLlmIdInRegistry,
  resolveValidLlmId,
  useStoreLlms,
} from "@/features/chat/hooks/use-llm-registry";
import { cn } from "@/lib/utils";
import { ConversationMiniDock } from "@/chat-dock/ConversationMiniDock";
import { PaneFullScreenButton } from "@/chat-dock/PaneFullScreenButton";
import { usePaneFullScreen } from "@/chat-dock/pane-full-screen";
import { WorkbenchTitleBar, useTopBarPlacement } from "@/chat-dock/workbench-title-bar";
import { shouldUseCustomTitleBar } from "@/shell/custom-title-bar";
import { useDesktopTitleBarSlot } from "@/shell/desktop-titlebar-slot";
import {
  getChatSidePanelState,
  patchChatSidePanelState,
  removePaneState,
  setPaneState,
} from "@/chat-dock/conversation-pane-state-store";
import {
  getMiniDockApi,
  openChatInWorkbench,
  showPaneTool,
  toggleToolsPanel,
} from "@/chat-dock/dock-actions";
import { useChatUiStore } from "@/chat-dock/chat-ui-store";
import { sidePanelForNewChat } from "@/chat-dock/side-panel-start";
import { NEW_CHAT_DRAFT_CHAT_ID } from "@/features/chat/lib/new-chat-draft";
import { WorkspaceMrAction } from "@/features/mr-hub/components/WorkspaceMrAction";
import {
  filterWorkspacePickerOptions,
  type WorkspacePickerOption,
} from "./new-chat-workspace-picker";
import {
  isExplorationWorkspaceCategory,
  type ExplorationWorkspaceCategory,
} from "@shared/workspace-types";
import {
  mainProjectName,
  worktreeRequestForProject,
} from "@/features/workspace/lib/worktree-dialog";
import { knownWorkspaceLabels } from "@/features/workspace/lib/worktree-naming";
import { NewChatActivityCards } from "./new-chat-activity";
import { ArtifactIntentPill } from "@/features/artifact/ArtifactIntentPill";
import { canStartArtifactChats } from "@/features/artifact/artifact-availability";
import { artifactChatPrompt, ArtifactRuntimeMismatchError } from "@/features/artifact/artifact-chat";
import {
  artifactIntentParam,
  parseArtifactIntent,
  sameArtifactIntent,
  type ArtifactIntent,
} from "@/features/artifact/artifact-intent";
import { invalidateArtifactLists } from "@/features/artifact/artifact-queries";
import { settle } from "@/lib/settle";
import type { NewChatGoal } from "@/features/chat/composer/goal-command";
import { setNewChatGoal } from "@/features/chat/composer/run-goal-command";

const NEW_CHAT_SIDE_PANEL_CHAT_ID = NEW_CHAT_DRAFT_CHAT_ID;
const NEW_CHAT_PANE_ID = "new-chat:draft";
const LOCAL_WORK_TARGET_ID = "local";
/** Menu-sized (16px) project icons; an emoji gets the same box and a matching size. */
const PICKER_WORKSPACE_ICON_CLASS = "size-4 text-sm";
const NOOP = () => {};

function getGreeting(t: (key: string) => string): string {
  const hour = new Date().getHours();
  if (hour < 12) return t("common:greetings.0");
  if (hour < 17) return t("common:greetings.1");
  return t("common:greetings.2");
}

type RetainedNewChat = {
  chatId: string;
  workspaceId: string;
  runtimeUrl: string;
};

type PendingStarterPack = {
  category: ExplorationWorkspaceCategory;
  label: string;
  ownerKey: string;
};

function NewChatPanelMenu({
  paneId,
  variant = "page",
}: {
  paneId: string;
  /** `titlebar` drops the chip chrome: on Windows this control is hoisted into
   *  the OS titlebar, where a `bg-background/70` card reads as a stray dark box
   *  against the sidebar-tinted shell instead of a control on a page. There it
   *  borrows the titlebar's own transparent button treatment instead. */
  variant?: "page" | "titlebar";
}) {
  const { t } = useTranslation("chat");
  const inTitlebar = variant === "titlebar";
  // The toggle names its shortcut as the user bound it (Settings → Shortcuts).
  const sidePanelShortcut = useShortcutLabel("dock.toggle");
  // Full screen, the side bar is the whole pane: there is nothing to toggle.
  const fullScreen = usePaneFullScreen(paneId);
  // One toggle shows or hides the side panel; its tab strip's "+" (or the command
  // palette) adds tools, as in the chat header.
  return (
    <div
      className={cn(
        "flex h-7 items-center overflow-hidden rounded-md text-muted-foreground",
        inTitlebar
          ? "bg-transparent"
          : "border border-border/40 bg-background/70",
      )}
      data-chat-panel-controls
    >
      <PaneFullScreenButton
        paneId={paneId}
        className={inTitlebar || fullScreen ? undefined : "border-r border-border/40"}
      />
      {!fullScreen && (
        <Button
          variant="ghost"
          size="icon"
          className="h-full w-7 rounded-none [&_svg]:size-3.5"
          onClick={() => toggleToolsPanel(paneId)}
          title={`${t("toggle_side_bar")} (${sidePanelShortcut})`}
          aria-label={t("toggle_side_bar")}
        >
          <PanelRightIcon className="h-4 w-4" />
        </Button>
      )}
    </div>
  );
}

/**
 * The page as a draft tab of a full-screen workbench, not the route: it works
 * in the host pane's workbench, and its chat, once the first message is sent,
 * takes the tab's place (openNewChatTab in dock-actions).
 */
export type NewChatPageTab = { paneId: string; close: () => void };

export function NewChatPage({
  workspaceId,
  tab,
  artifact,
  initialPrompt,
}: {
  workspaceId?: string | null;
  tab?: NewChatPageTab;
  /** What the chat is for when it starts from an artifact (`artifactIntentParam`). */
  artifact?: string;
  /** Words to start the composer with. */
  initialPrompt?: string;
}) {
  const { t } = useTranslation(["chat", "common", "sidebar", "workspace"]);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { activeSpace, runtimeUrl } = useActiveSpace();
  const webClientUrl = useWebClientUrl();
  const gitlabStatusQuery = useQuery({
    queryKey: ["mr-hub", "gitlab-status", runtimeUrl],
    queryFn: () => fetchGitlabStatus(runtimeUrl!),
    enabled: Boolean(runtimeUrl),
    staleTime: 30_000,
  });
  const gitlabImportAvailable = Boolean(
    gitlabStatusQuery.data?.connected && gitlabStatusQuery.data.gitlab_url,
  );
  const activeWorkspaceId = useActiveWorkspaceId();
  const { data: localWorkspaces = [] } = useWorkspaces();
  const { data: storedRemoteWorkspaces = [] } = useQuery({
    queryKey: queryKeys.remoteWorkspaces(),
    queryFn: () => getElectronAPI().listRemoteWorkspaces(),
    enabled: activeSpace.kind === "ssh",
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const remoteWorkspaces = useMemo(() =>
    activeSpace.kind === "ssh"
      ? storedRemoteWorkspaces.filter((workspace) =>
          activeSpace.workspaceIds.includes(workspace.id),
        )
      : [], [activeSpace.kind, activeSpace.workspaceIds, storedRemoteWorkspaces]);
  const user = useUser();
  const chat = useChat();

  const workspaceOptions = useMemo<WorkspacePickerOption[]>(
    () =>
      activeSpace.kind === "local"
        ? localWorkspaces.map((workspace) => ({
            id: workspace.id,
            label: workspace.is_projectless ? t('chat:no_project') : workspace.label,
            isProjectless: workspace.is_projectless,
            kind: "local" as const,
            targetId: LOCAL_WORK_TARGET_ID,
            workspaceRoot: workspace.workspace_root,
            lastUsedAt:
              workspace.last_updated_at ??
              workspace.updated_at ??
              workspace.last_seen_at ??
              workspace.created_at ??
              "",
            appearance: workspace.appearance ?? null,
          }))
        : remoteWorkspaces.map((workspace) => ({
            id: workspace.id,
            label: workspace.label,
            kind: "ssh" as const,
            targetId: activeSpace.hostId ?? activeSpace.id,
            workspaceRoot: workspace.remoteRoot,
            lastUsedAt: workspace.updatedAt,
            appearance: workspace.appearance ?? null,
          })),
    [
      activeSpace.hostId,
      activeSpace.id,
      activeSpace.kind,
      localWorkspaces,
      remoteWorkspaces,
      t,
    ],
  );

  const [selectedWorkspace, setSelectedWorkspace] = useState<string | null>(
    workspaceId ??
      activeSpace.lastActiveWorkspaceId ??
      activeWorkspaceId ??
      null,
  );
  // Reconnecting a machine preserves the choice; a different account, login
  // session or Space does not. Filter before effects so it cannot flash or send.
  const starterPackOwnerKey = JSON.stringify([user?.id, activeSpace.id, desktopStreamManager.getSessionGeneration()]);
  const appliedWorkspaceRoute = useRef<{ ownerKey: string; workspaceId: string | null } | null>(null);
  const [starterPackSelection, setPendingStarterPack] =
    useState<PendingStarterPack | null>(null);
  const pendingStarterPack = starterPackSelection?.ownerKey === starterPackOwnerKey
    ? starterPackSelection : null;
  const [workInNewWorktree, setWorkInNewWorktree] = useState(false);
  // A chat about an artifact (make one, fork one, fix one) until the user
  // dismisses it or sends; its first message is worded for the agent then.
  // Not in a Remote SSH Space, whose chats get no artifact tools: the actions
  // that start one are hidden there, and a stale link starts a plain chat.
  const artifactChats = canStartArtifactChats(activeSpace.kind);
  const [artifactIntent, setArtifactIntent] = useState<ArtifactIntent | null>(() =>
    artifactChats ? parseArtifactIntent(artifact) : null,
  );
  useEffect(() => {
    const next = artifactChats ? parseArtifactIntent(artifact) : null;
    setArtifactIntent((current) => (sameArtifactIntent(current, next) ? current : next));
  }, [artifact, artifactChats]);
  const artifactRuntimeUrl = useRuntimeUrl();
  const [noProjectPending, setNoProjectPending] = useState(false);
  const [noProjectError, setNoProjectError] = useState<string | null>(null);
  const workspaceSelectionVersion = useRef(0);
  // A Space switch renders before the selection-restoring effect. Never bind
  // the new endpoint to the previous Space's project, even for one render.
  const selectedSpaceWorkspaceId = workspaceOptions.some((workspace) => workspace.id === selectedWorkspace)
    ? selectedWorkspace : null;
  const draftWorkspaceId = pendingStarterPack ? null : selectedSpaceWorkspaceId;
  const submissionOwner = useSpaceActionOwner([
    'new-chat',
    workspaceId,
    selectedSpaceWorkspaceId,
    pendingStarterPack?.category,
    workInNewWorktree,
    artifactIntent ? artifactIntentParam(artifactIntent) : null,
  ]);
  const newChatSubmissionSession = useMemo(
    () => new NewChatSubmissionSession<RetainedNewChat>(),
    [submissionOwner.key, submissionOwner.enabled],
  );
  const createChatMutation = useMutation({
    mutationFn: (submission: Promise<RetainedNewChat>) => submission,
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceChatsAll(),
      });
    },
  });
  useEffect(() => {
    // A pending request belongs to the old composer intent; it cannot keep a
    // different Space/account's New Chat busy or surface its eventual error.
    createChatMutation.reset();
    workspaceSelectionVersion.current++;
    setNoProjectPending(false);
    setNoProjectError(null);
  }, [newChatSubmissionSession, createChatMutation.reset]);
  const defaults = useDefaults();
  const chatModeEnabled = useChatModeEnabled();
  const isHostedChatMode = !tab && chatModeEnabled && defaults.chatMode === "chat";
  // A draft tab's pane is its host's; the page owns (and names) no pane then.
  const newChatPaneId = tab
    ? tab.paneId
    : !isHostedChatMode && draftWorkspaceId ? NEW_CHAT_PANE_ID : null;
  const selectedWorkspaceChatRuntimeUrl = runtimeUrl;
  const [pendingPrefs, setPendingPrefs] = useState<ComposerPreferences>(() =>
    newChatComposerPreferences(defaults),
  );
  const {
    llms,
    canUseLlms,
    canRefreshLlms,
    refreshLlms,
    isRefreshing: isRefreshingLlms,
  } = useStoreLlms(
    selectedWorkspaceChatRuntimeUrl,
    pendingPrefs.incognito === true,
  );

  // An artifact chat can't be incognito: those chats get no artifact tools, so
  // the agent couldn't do what the pill says. Switching incognito off clears
  // the model the way the composer's own toggle does; the effect below then
  // picks one from the standard list.
  useEffect(() => {
    if (artifactIntent && pendingPrefs.incognito) {
      setPendingPrefs((prev) => ({ ...prev, incognito: false, llm_id: null }));
    }
  }, [artifactIntent, pendingPrefs.incognito]);

  // If the LLM list arrives or changes, keep the new-chat draft on a valid model.
  useEffect(() => {
    if ((pendingPrefs.harness_id ?? 'cairnly') !== 'cairnly' || !canUseLlms || llms.length === 0) return;
    const next = isLlmIdInRegistry(llms, pendingPrefs.llm_id)
      ? pendingPrefs.llm_id
      : resolveValidLlmId(llms, defaults.llmId);
    if (pendingPrefs.llm_id !== next) {
      setPendingPrefs((prev) => ({ ...prev, llm_id: next }));
    }
    // Catalog availability is machine-specific; fallback only this composer.
    // A different Space cannot rewrite the user's app-wide default.
  }, [canUseLlms, defaults.llmId, llms, pendingPrefs.incognito, pendingPrefs.llm_id, pendingPrefs.harness_id]);

  useEffect(() => {
    const routeChanged = appliedWorkspaceRoute.current?.ownerKey !== starterPackOwnerKey
      || appliedWorkspaceRoute.current?.workspaceId !== (workspaceId ?? null);
    // Registration can publish the first project before chat allocation
    // finishes. That is not a new selection and must not revoke its own lease.
    // Explicit picker/Space changes still supersede the pending submission.
    if (!routeChanged && createChatMutation.isPending) return;
    const requested =
      workspaceId && activeSpace.workspaceIds.includes(workspaceId)
        ? workspaceId
        : null;
    const focused =
      activeWorkspaceId && activeSpace.workspaceIds.includes(activeWorkspaceId)
        ? activeWorkspaceId
        : null;
    const sameOwner = appliedWorkspaceRoute.current?.ownerKey === starterPackOwnerKey;
    appliedWorkspaceRoute.current = { ownerKey: starterPackOwnerKey, workspaceId: workspaceId ?? null };
    // The route is a selection intent, not a permanent override of the picker.
    // Inventory refreshes and failed sends keep the user's current project.
    setSelectedWorkspace((current) => {
      const retained = workspaceOptions.some(workspace => workspace.id === current) ? current : null;
      return (routeChanged ? requested ?? (sameOwner ? retained : null) : retained)
        ?? focused ?? activeSpace.lastActiveWorkspaceId ?? workspaceOptions[0]?.id ?? null;
    });
  }, [
    activeSpace.id,
    activeSpace.lastActiveWorkspaceId,
    activeSpace.workspaceIds,
    activeWorkspaceId,
    createChatMutation.isPending,
    starterPackOwnerKey,
    workspaceId,
    workspaceOptions,
  ]);

  useEffect(() => {
    setPendingStarterPack(null);
    setWorkInNewWorktree(false);
  }, [starterPackOwnerKey, workspaceId]);

  useEffect(() => {
    if (tab || !newChatPaneId || !draftWorkspaceId) return;
    setPaneState(newChatPaneId, {
      workspaceId: draftWorkspaceId,
      chatId: NEW_CHAT_SIDE_PANEL_CHAT_ID,
    });
  }, [draftWorkspaceId, newChatPaneId]);

  useEffect(() => {
    if (tab || !newChatPaneId) return;
    return () => {
      removePaneState(newChatPaneId);
    };
  }, [newChatPaneId, tab]);

  const selectedWorkspaceOption = useMemo(
    () =>
      workspaceOptions.find(
        (workspace) => workspace.id === selectedWorkspace,
      ) ?? null,
    [selectedWorkspace, workspaceOptions],
  );
  const draftWorkspaceOption = pendingStarterPack
    ? null
    : selectedWorkspaceOption;
  const selectedLocalWorkspace = useMemo(
    () =>
      localWorkspaces.find((workspace) => workspace.id === selectedWorkspace) ??
      null,
    [localWorkspaces, selectedWorkspace],
  );
  const canWorkInNewWorktree = Boolean(
    !pendingStarterPack &&
      !draftWorkspaceOption?.isProjectless &&
      draftWorkspaceOption?.kind === "local" &&
      selectedLocalWorkspace?.git_identity &&
      !selectedLocalWorkspace.exploration_category,
  );
  const selectedRemoteWorkspace = useMemo(
    () =>
      remoteWorkspaces.find((workspace) => workspace.id === draftWorkspaceId) ??
      null,
    [draftWorkspaceId, remoteWorkspaces],
  );
  const selectedWorkTargetId =
    activeSpace.kind === 'local' ? LOCAL_WORK_TARGET_ID : activeSpace.hostId ?? activeSpace.id;
  const [workspaceSearchQuery, setWorkspaceSearchQuery] = useState("");
  const [isProjectMenuOpen, setIsProjectMenuOpen] = useState(false);
  const workspaceListRef = useRef<HTMLDivElement>(null);
  const templatesQuery = useWorkspaceTemplates(isProjectMenuOpen || pendingStarterPack !== null);
  const starterPacks = templatesQuery.templates;
  const selectedStarterPackUnavailable = Boolean(pendingStarterPack && templatesQuery.canUseTemplates
    && !starterPacks.some(template => template.category === pendingStarterPack.category));
  const starterPackSubmissionBlocked = Boolean(pendingStarterPack
    && (!templatesQuery.canUseTemplates || selectedStarterPackUnavailable));
  const filteredWorkspaceOptions = useMemo(
    () =>
      filterWorkspacePickerOptions(
        workspaceOptions.filter((option) => !option.isProjectless),
        selectedWorkTargetId,
        workspaceSearchQuery,
      ),
    [selectedWorkTargetId, workspaceOptions, workspaceSearchQuery],
  );
  const gitStatusEnabled = Boolean(
    (draftWorkspaceOption?.kind === "local" && !draftWorkspaceOption.isProjectless) ||
    selectedRemoteWorkspace?.connected === true,
  );
  const gitFallbackBranch =
    selectedLocalWorkspace?.git_identity?.branch ??
    selectedRemoteWorkspace?.gitIdentity?.branch ??
    null;
  const workspaceSsh = useMemo(() => {
    if (!selectedRemoteWorkspace?.connected) return null;
    return {
      host: selectedRemoteWorkspace.host,
      user: selectedRemoteWorkspace.user,
      port: selectedRemoteWorkspace.port,
      configAlias: selectedRemoteWorkspace.configAlias,
      remotePath: selectedRemoteWorkspace.remoteRoot,
    };
  }, [selectedRemoteWorkspace]);
  const workspacePath =
    draftWorkspaceOption?.kind === "local" && !draftWorkspaceOption.isProjectless
      ? draftWorkspaceOption.workspaceRoot
      : null;
  const canLoadWorkspaceChats = Boolean(
    draftWorkspaceId &&
    selectedWorkspaceChatRuntimeUrl &&
    !isHostedChatMode &&
    (draftWorkspaceOption?.kind !== "ssh" ||
      selectedRemoteWorkspace?.connected),
  );

  const handleWorkspacePickerChange = useCallback(
    (value: string) => {
      if (!value) return;
      workspaceSelectionVersion.current++;
      setNoProjectPending(false);
      setNoProjectError(null);
      setPendingStarterPack(null);
      setWorkInNewWorktree(false);
      setSelectedWorkspace(value);
    },
    [],
  );

  const handleNoProject = async () => {
    if (noProjectPending || activeSpace.kind !== 'local') return;
    const lease = submissionOwner.tryCapture();
    if (!lease) return;
    const version = ++workspaceSelectionVersion.current;
    setNoProjectPending(true); setNoProjectError(null);
    const settled = await settle(async () => {
      const result = await getElectronAPI().ensureNoProjectWorkspace();
      if (!lease.isCurrent() || version !== workspaceSelectionVersion.current) return;
      await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() });
      if (lease.isCurrent() && version === workspaceSelectionVersion.current) handleWorkspacePickerChange(result.workspaceId);
    });
    if (!settled.ok) {
      const error = settled.error;
      if (lease.isCurrent() && version === workspaceSelectionVersion.current) {
        setNoProjectError(error instanceof Error ? error.message : t('chat:failed_create_chat'));
      }
    }
    if (version === workspaceSelectionVersion.current) setNoProjectPending(false);
  };

  const getVerifiedTemplate = templatesQuery.getVerifiedTemplate;
  const activeSpaceKind = activeSpace.kind;
  const tryCaptureSubmission = submissionOwner.tryCapture;
  const handleStarterPackChange = useCallback(
    (template: WorkspaceStarterPack) => {
      const verified = getVerifiedTemplate(template.category);
      if (!verified) return;
      workspaceSelectionVersion.current++;
      setNoProjectPending(false);
      setNoProjectError(null);
      setPendingStarterPack({
        category: template.category,
        label: verified.display_name,
        ownerKey: starterPackOwnerKey,
      });
      setWorkInNewWorktree(false);
    },
    [starterPackOwnerKey, getVerifiedTemplate],
  );

  const handleAddLocalWorkspace = useCallback(() => {
    openAddProjectDialog("local");
  }, []);

  const handleOpenActivityChat = useCallback(
    (workspaceId: string, chatId: string) => {
      navigate({
        to: "/workspace/$workspaceId/chat/$chatId",
        params: { workspaceId, chatId },
      });
    },
    [navigate],
  );

  const [retainedScratchpadChatId, setRetainedScratchpadChatId] = useState<
    string | null
  >(null);

  const handleSubmit = useCallback(
    async (
      prompt: string,
      composerPreferences: ComposerPreferences,
      scratchpad?: ScratchComposerSubmission,
      _onAdmitted?: () => void,
      goal?: NewChatGoal,
    ) => {
      if (noProjectPending) return false;
      // A Space change may render before its cleanup effect runs. Never let a
      // retained local starter-pack draft create a project on another machine.
      if (pendingStarterPack && activeSpaceKind !== "local") {
        throw new Error(t("chat:add_remote_workspace_first"));
      }
      if (pendingStarterPack && !getVerifiedTemplate(pendingStarterPack.category)) return false;
      const trimmedPrompt = prompt.trim();
      const intent = artifactIntent;
      const optimisticTitle = trimmedPrompt
        ? deriveNewChatTitle(prompt, scratchpad?.scratchRefs ?? [])
        : null;
      const submittedPrefs = composerPreferences;
      const payload: NewChatSubmissionPayload = {
        prompt,
        composerPreferences: submittedPrefs,
        scratchpad,
      };
      const shouldCreateWorktree = workInNewWorktree && canWorkInNewWorktree;
      // Named after its project (`cairnly-grizzly`), never after the prompt.
      const worktreeLabels = shouldCreateWorktree ? knownWorkspaceLabels(queryClient) : null;
      const worktreeRequest = worktreeLabels
        ? worktreeRequestForProject(
            selectedLocalWorkspace
              ? mainProjectName(selectedLocalWorkspace, (id) => worktreeLabels.get(id))
              : t("chat:new_chat_title"),
            worktreeLabels.values(),
          )
        : null;
      const sourceWorkspaceId = selectedSpaceWorkspaceId;
      const lease = tryCaptureSubmission();
      if (!lease) return false;
      const sessionGeneration = desktopStreamManager.getSessionGeneration();
      // An admitted send may finish after its view or Space changes, but never
      // publish UI state into another login session (even for the same user).
      const isSubmissionSessionCurrent = () =>
        getHostStateSnapshot().user?.id === lease.owner.accountId &&
        desktopStreamManager.getSessionGeneration() === sessionGeneration;
      const requestedWorkspaceId =
        pendingStarterPack || worktreeRequest
          ? null
          : (selectedSpaceWorkspaceId ?? workspaceOptions[0]?.id ?? null);
      const requestedTargetScopeWorkspaceId =
        pendingStarterPack != null
          ? `starter-pack:${pendingStarterPack.category}`
          : worktreeRequest && sourceWorkspaceId
            ? `worktree:${sourceWorkspaceId}`
            : requestedWorkspaceId;
      const submission = newChatSubmissionSession.start(payload, {
        isCurrent: lease.isCurrent,
        targetScope: {
          workspaceId: requestedTargetScopeWorkspaceId,
          runtimeUrl: selectedWorkspaceChatRuntimeUrl,
        },
        targetScopeOf: (target) => ({
          workspaceId: target.workspaceId,
          runtimeUrl: target.runtimeUrl,
        }),
        createChat: async () => {
          let targetWorkspaceId: string | null;
          if (pendingStarterPack) {
            const result = await getElectronAPI().ensureDefaultWorkspace({
              category: pendingStarterPack.category,
              owner: lease.owner,
            });
            targetWorkspaceId = result.workspaceId;
            void queryClient.invalidateQueries({
              queryKey: queryKeys.workspaces(),
            });
          } else if (worktreeRequest && sourceWorkspaceId) {
            const created = await getElectronAPI().createWorktreeWorkspace(
              sourceWorkspaceId,
              worktreeRequest,
              lease.owner,
            );
            targetWorkspaceId = created.id;
            void queryClient.invalidateQueries({
              queryKey: queryKeys.workspaces(),
            });
          } else {
            targetWorkspaceId =
              selectedSpaceWorkspaceId ?? workspaceOptions[0]?.id ?? null;
            if (!targetWorkspaceId) {
              if (activeSpaceKind === "ssh") {
                throw new Error(t("chat:add_remote_workspace_first"));
              }
              const result = await getElectronAPI().ensureDefaultWorkspace({ owner: lease.owner });
              targetWorkspaceId = result.workspaceId;
              void queryClient.invalidateQueries({
                queryKey: queryKeys.workspaces(),
              });
            }
          }

          // Project registration and Space connection already own the endpoint.
          // Chat allocation cannot reconnect, retarget, or take project focus.
          if (!lease.isCurrent()) throw new Error('Chat setup was superseded by a Space or connection change.');
          const targetRuntimeUrl = lease.owner.runtimeUrl;

          // Create the chat with an optimistic title so the sidebar / header
          // never shows a UUID fallback. Retain its identity before any later
          // fetch or prompt request can fail. It is a placeholder: once the
          // prompt is in, the runtime names the chat with the chat's own model.
          const newChat = await createChat(
            targetRuntimeUrl,
            targetWorkspaceId,
            {
              title: optimisticTitle,
              titleIsPlaceholder: true,
              composerPreferences: submittedPrefs,
            },
          );
          const target = {
            chatId: newChat.chat_id,
            workspaceId: targetWorkspaceId,
            runtimeUrl: targetRuntimeUrl,
          };
          // The submission retains the allocated Chat, but a superseded setup
          // must not publish UI state, send a prompt or navigate to it.
          if (!lease.isCurrent()) return target;
          // `/goal <condition>` typed here submitted the condition as this
          // chat's first message. Attach the goal now, in the window between
          // the chat existing and its prompt being sent, so the first turn is
          // already working toward it. Claiming it later -- when the chat view
          // mounts -- races that turn: a quick one can finish before the goal
          // is armed, and then nothing loops until the user types again.
          if (goal) {
            await setNewChatGoal(targetRuntimeUrl, targetWorkspaceId, newChat.chat_id, goal);
          }
          setRetainedScratchpadChatId(newChat.chat_id);
          // The page's own side panel becomes the chat's. A draft tab has
          // none: it lives in its host's workbench, which stays the host's.
          const draftSidePanelState = tab
            ? null
            : getChatSidePanelState(targetWorkspaceId, NEW_CHAT_SIDE_PANEL_CHAT_ID);
          const liveMiniDockState = !tab && newChatPaneId
            ? getMiniDockApi(newChatPaneId)?.toJSON()
            : undefined;
          // The tools set up here carry over, put away: a chat starts with its
          // side panel collapsed, and opening it there is the chat's own choice.
          const newChatSidePanel = sidePanelForNewChat(draftSidePanelState, liveMiniDockState);
          if (newChatSidePanel) {
            patchChatSidePanelState(targetWorkspaceId, newChat.chat_id, newChatSidePanel);
          }
          desktopStreamManager.updateChat(target, newChat);
          return target;
        },
        prepareChat: async (target, attempt) => {
          // If the user edits the retained draft before retrying, keep the same
          // Chat but persist its latest title and composer preferences.
          if (!attempt.created) {
            const updatedChat = await updateChat(
              target.runtimeUrl,
              target.workspaceId,
              target.chatId,
              {
                title: optimisticTitle,
                titleIsPlaceholder: true,
                composerPreferences: submittedPrefs,
              },
            );
            if (lease.isCurrent()) desktopStreamManager.updateChat(target, updatedChat);
          }
        },
        sendPrompt: async (target, submissionId) => {
          if (!trimmedPrompt && !scratchpad) return true;
          let message = prompt;
          if (intent) {
            try {
              message = await artifactChatPrompt(intent, prompt, target, {
                artifactRuntimeUrl,
                forkTitle: (title) => t("chat:artifact_fork_title", { title }),
              });
            } catch (error) {
              throw error instanceof ArtifactRuntimeMismatchError
                ? new Error(t("chat:artifact_intent_local_only"))
                : error;
            }
            invalidateArtifactLists(queryClient, target.runtimeUrl);
          }
          const result = await desktopStreamManager.send(
            target,
            message,
            submittedPrefs,
            {
              submissionId,
              scratchDraftId: scratchpad?.scratchDraftId,
              scratchRefs: scratchpad?.scratchRefs,
            },
          );
          if (!result.accepted && isSubmissionSessionCurrent()) {
            // The source composer may already be unmounted. Restore its exact
            // serialized Lexical draft into the allocated Chat so the user can
            // edit and retry without returning to the new-chat route.
            const drafts = useChatUiStore.getState();
            const sourceDraft = drafts.getComposerDraft(
              requestedWorkspaceId,
              NEW_CHAT_SIDE_PANEL_CHAT_ID,
            );
            drafts.setComposerDraft(
              target.workspaceId,
              target.chatId,
              sourceDraft || prompt,
            );
          }
          return result.accepted;
        },
        onSubmissionStarted: (target) => {
          setSelectedWorkspace(target.workspaceId);
          setWorkInNewWorktree(false);
          setPendingStarterPack(null);
          setArtifactIntent(null);
          void queryClient.invalidateQueries({
            queryKey: queryKeys.workspaceChatsAll(),
          });
          // A draft tab's chat takes the tab's place in its workbench; one in
          // another project opens as any chat of it would.
          if (tab) {
            const inWorkbench = openChatInWorkbench(tab.paneId, target.workspaceId, target.chatId);
            tab.close();
            if (inWorkbench) return;
          }
          void navigate({
            to: "/workspace/$workspaceId/chat/$chatId",
            params: { workspaceId: target.workspaceId, chatId: target.chatId },
          });
        },
        rejectionError: (target) =>
          new Error(
            (isSubmissionSessionCurrent()
              ? desktopStreamManager.getState(target).error
              : null) ??
              t("chat:failed_create_chat"),
          ),
      });
      // `start` acquires admission synchronously. Returning false here leaves the
      // composer's serialized draft untouched while the first submit is active.
      if (!submission) return false;

      try {
        await createChatMutation.mutateAsync(submission);
        return true;
      } catch {
        return false;
      }
    },
    [
      activeSpaceKind,
      artifactIntent,
      artifactRuntimeUrl,
      createChatMutation,
      navigate,
      newChatSubmissionSession,
      newChatPaneId,
      noProjectPending,
      pendingStarterPack,
      getVerifiedTemplate,
      queryClient,
      runtimeUrl,
      selectedSpaceWorkspaceId,
      selectedLocalWorkspace,
      selectedWorkspaceChatRuntimeUrl,
      t,
      tab,
      canWorkInNewWorktree,
      workInNewWorktree,
      tryCaptureSubmission,
      workspaceOptions,
    ],
  );

  const placeholderChat: ChatSummary = useMemo(
    () => ({
      chat_id: "__new__",
      title: null,
      status: "active",
      is_pinned: false,
      metadata: {},
      extra: {},
      model: null,
      composer_preferences: pendingPrefs,
      workspace_id: draftWorkspaceId,
      workspace_root: draftWorkspaceOption?.workspaceRoot ?? null,
      scope: {
        kind: "workspace" as const,
        workspace_root: draftWorkspaceOption?.workspaceRoot ?? null,
      },
      tool_count:
        draftWorkspaceId === activeWorkspaceId ? (chat?.tool_count ?? 0) : 0,
      local_tools:
        draftWorkspaceId === activeWorkspaceId ? (chat?.local_tools ?? []) : [],
      warnings: [],
    }),
    [
      pendingPrefs,
      draftWorkspaceId,
      chat?.local_tools,
      chat?.tool_count,
      activeWorkspaceId,
      draftWorkspaceOption?.workspaceRoot,
    ],
  );

  const userName =
    user?.name?.split(" ")[0] || user?.username || t("chat:guest_name");
  const greeting = useMemo(() => getGreeting(t), [t]);
  const selectedWorkspaceName =
    draftWorkspaceOption?.isProjectless ? null : pendingStarterPack?.label ?? draftWorkspaceOption?.label ?? null;
  const [hasMountedHostedChat, setHasMountedHostedChat] =
    useState(isHostedChatMode);
  useEffect(() => {
    if (isHostedChatMode) {
      setHasMountedHostedChat(true);
    }
  }, [isHostedChatMode]);

  const handleSwitchToCodeMode = useCallback(() => {
    defaultsManager.patch({ chatMode: "code" });
  }, []);
  const handleOpenDesktopSettings = useCallback(() => {
    defaultsManager.patch({ chatMode: "code" });
    navigate({ to: "/settings" });
  }, [navigate]);
  const handleOpenGitReview = useCallback(() => {
    if (!newChatPaneId) return;
    showPaneTool(newChatPaneId, "git");
  }, [newChatPaneId]);
  const composerBottomAccessory = useMemo(
    () =>
      draftWorkspaceId ? (
        // The same tucked strip a chat docks under its composer.
        <RunContextStrip>
          <ComposerGitIsland
            compact
            workspaceId={draftWorkspaceId}
            enabled={gitStatusEnabled}
            fallbackBranch={gitFallbackBranch}
            onReviewGit={newChatPaneId ? handleOpenGitReview : undefined}
          />
        </RunContextStrip>
      ) : null,
    [
      draftWorkspaceId,
      gitFallbackBranch,
      gitStatusEnabled,
      handleOpenGitReview,
      newChatPaneId,
    ],
  );

  const [composerFill, setComposerFill] = useState<ComposerFillRequest | null>(null);
  const handleNoProjectRef = useRef(handleNoProject);
  useLayoutEffect(() => {
    handleNoProjectRef.current = handleNoProject;
  });
  const prepMovesToNoProject = selectedWorkTargetId === LOCAL_WORK_TARGET_ID
    && !draftWorkspaceOption?.isProjectless;
  // An artifact chat starts out of any project, where this machine offers
  // that: an artifact is kept in Artifacts, not in a project. The user can
  // still pick one. Words passed in (an artifact's "Ask Cairnly to fix") fill
  // the composer once.
  // The page settles its selection (route, focus, Space) as it mounts, which
  // can supersede an early move; try again once it is idle, a few times.
  const appliedArtifactProject = useRef<{ key: string; attempts: number } | null>(null);
  useEffect(() => {
    if (!artifactIntent || activeSpace.kind !== "local") return;
    const key = artifactIntentParam(artifactIntent);
    const applied = appliedArtifactProject.current?.key === key ? appliedArtifactProject.current : null;
    if (applied && applied.attempts < 0) return;
    if (!prepMovesToNoProject) {
      appliedArtifactProject.current = { key, attempts: -1 };
      return;
    }
    if (noProjectPending || !submissionOwner.enabled || workspaceOptions.length === 0) return;
    const attempts = applied?.attempts ?? 0;
    if (attempts >= 3) return;
    appliedArtifactProject.current = { key, attempts: attempts + 1 };
    void handleNoProjectRef.current();
  }, [activeSpace.kind, artifactIntent, noProjectPending, prepMovesToNoProject, submissionOwner.enabled, workspaceOptions.length]);
  const appliedInitialPrompt = useRef<string | null>(null);
  useEffect(() => {
    if (!initialPrompt || appliedInitialPrompt.current === initialPrompt) return;
    appliedInitialPrompt.current = initialPrompt;
    setComposerFill((current) => ({ text: initialPrompt, nonce: (current?.nonce ?? 0) + 1 }));
  }, [initialPrompt]);
  // The accessories hang below the composer without moving it, over the top
  // of the lower half; that half starts below them instead.
  const [composerAccessories, setComposerAccessories] =
    useState<HTMLDivElement | null>(null);
  const composerAccessoriesHeight = useElementHeight(composerAccessories);
  const belowComposerStyle = useMemo(
    () => ({
      paddingTop: `max(0px, ${composerAccessoriesHeight}px)`,
    }),
    [composerAccessoriesHeight],
  );

  const customTitleBar = shouldUseCustomTitleBar();
  const newChatTitle = t("chat:new_chat_title");
  // Full screen, the new chat is one of the workbench's tabs, which names it
  // already: the bar names only the project, as a chat's bar does.
  const projectOnly =
    usePaneFullScreen(newChatPaneId) && Boolean(selectedWorkspaceName);
  const titleLabel = projectOnly
    ? selectedWorkspaceName!
    : selectedWorkspaceName
      ? `${selectedWorkspaceName} / ${newChatTitle}`
      : newChatTitle;
  const titleParts = useMemo(
    () =>
      projectOnly ? (
        <span className="min-w-0 truncate font-medium">
          {selectedWorkspaceName}
        </span>
      ) : (
        <>
          {selectedWorkspaceName && (
            <>
              <span className="shrink-0 truncate font-normal text-muted-foreground">
                {selectedWorkspaceName}
              </span>
              <span className="shrink-0 text-muted-foreground/60">/</span>
            </>
          )}
          <span className="min-w-0 truncate">{newChatTitle}</span>
        </>
      ),
    [newChatTitle, projectOnly, selectedWorkspaceName],
  );
  const titlebarTitle = useMemo(
    () => (
      <div className="flex min-w-0 max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-left text-sm">
        {titleParts}
      </div>
    ),
    [titleParts],
  );
  const workspaceMrAction = useMemo(
    () =>
      draftWorkspaceId ? (
        <WorkspaceMrAction workspaceId={draftWorkspaceId} />
      ) : null,
    [draftWorkspaceId],
  );
  const titlebarRight = useMemo(
    () => (
      <>
        {workspaceMrAction}
        <OpenInMenu path={workspacePath} ssh={workspaceSsh} />
        {newChatPaneId && (
          <NewChatPanelMenu paneId={newChatPaneId} variant="titlebar" />
        )}
      </>
    ),
    [newChatPaneId, workspaceMrAction, workspacePath, workspaceSsh],
  );
  // A draft tab's bar is its host's, in the tab strip or the title bar.
  const titlebarSlot = useMemo(
    () =>
      customTitleBar && !isHostedChatMode && !tab
        ? { title: titlebarTitle, titleLabel, right: titlebarRight }
        : null,
    [
      customTitleBar,
      isHostedChatMode,
      tab,
      titleLabel,
      titlebarRight,
      titlebarTitle,
    ],
  );
  const titlebarContent = useDesktopTitleBarSlot(titlebarSlot);
  const topBarPlacement = useTopBarPlacement(
    tab ? null : newChatPaneId,
    draftWorkspaceId
      ? { workspaceId: draftWorkspaceId, chatId: NEW_CHAT_SIDE_PANEL_CHAT_ID }
      : null,
  );

  const page = (
    <div className="relative h-full min-h-0 overflow-hidden bg-background">
      {titlebarContent}
      <div
        aria-hidden={isHostedChatMode}
        className={cn(
          "absolute inset-0 flex h-full min-h-0 flex-col bg-background",
          "transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none",
          isHostedChatMode
            ? "pointer-events-none translate-y-1 opacity-0"
            : "translate-y-0 opacity-100",
        )}
      >
        {!tab && !customTitleBar && topBarPlacement.kind === "row" && (
          <header className="drag flex h-10 shrink-0 items-center gap-2 bg-background px-3 py-1">
            <SidebarReopenControl />
            <div className="mr-auto flex min-w-0 max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-left text-sm">
              {titleParts}
            </div>
            {workspaceMrAction}
            <OpenInMenu path={workspacePath} ssh={workspaceSsh} />
            {newChatPaneId && <NewChatPanelMenu paneId={newChatPaneId} />}
          </header>
        )}
        {!tab && !customTitleBar && topBarPlacement.kind === "strip" && (
          <WorkbenchTitleBar
            placement={topBarPlacement}
            start={
              <>
                <SidebarReopenControl />
                {titlebarTitle}
              </>
            }
            end={
              <>
                {workspaceMrAction}
                <OpenInMenu path={workspacePath} ssh={workspaceSsh} />
                {newChatPaneId && <NewChatPanelMenu paneId={newChatPaneId} />}
              </>
            }
          />
        )}

        <div className="grid min-h-0 flex-1 grid-rows-[minmax(min-content,1fr)_minmax(0,1fr)] overflow-y-auto px-4 sm:px-8">
          <div className="flex flex-col justify-end gap-4 pt-6">
            <div>
              <div className="mx-auto flex w-full max-w-3xl flex-col px-2">
                <section className="flex w-full flex-col items-start gap-0.5 text-left">
                  <h1 className="text-2xl font-medium leading-tight tracking-tight text-foreground">
                    {greeting}, {userName}
                  </h1>
                  <div className="flex max-w-full items-center gap-1 text-sm text-muted-foreground">
                    <span className="shrink-0">{t("chat:work_on")}</span>
                    <SpaceSwitcher variant="inline" onSelect={() => {
                      setPendingStarterPack(null);
                      setWorkInNewWorktree(false);
                    }} />
                    <span className="shrink-0">{t("chat:in_project")}</span>
                    <DropdownMenu
                      open={isProjectMenuOpen}
                      onOpenChange={(open) => {
                        setIsProjectMenuOpen(open);
                        if (!open) {
                          setWorkspaceSearchQuery("");
                        }
                      }}
                    >
                      <DropdownMenuTrigger
                        render={
                          <Button
                            type="button"
                            variant="ghost"
                            className="h-8 w-auto min-w-0 max-w-88 gap-2 rounded-md px-1.5 text-sm font-normal text-muted-foreground shadow-none hover:bg-hover hover:text-foreground"
                          />
                        }
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          {/* The project's own icon and color, as in the
                              sidebar; Work on already names the machine. */}
                          {pendingStarterPack ? (
                            <SparklesIcon size="1em" className="shrink-0" />
                          ) : (
                            <WorkspaceIcon
                              appearance={draftWorkspaceOption?.appearance}
                              expanded
                              className={PICKER_WORKSPACE_ICON_CLASS}
                            />
                          )}
                          <span className="truncate border-b border-dotted border-foreground/30 font-medium text-foreground">
                            {pendingStarterPack?.label ??
                              draftWorkspaceOption?.label ??
                              t("chat:workspace_placeholder")}
                          </span>
                        </div>
                        <ChevronDownIcon
                          className="size-3.5 shrink-0"
                          aria-hidden
                        />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" className="min-w-72">
                        {selectedWorkTargetId === LOCAL_WORK_TARGET_ID && <>
                          <DropdownMenuItem disabled={noProjectPending} onSelect={() => void handleNoProject()}>
                            <SparklesIcon size="1em" aria-hidden />
                            <span className="flex-1">{t('chat:work_in_no_project')}</span>
                            {draftWorkspaceOption?.isProjectless && <CheckIcon size="1em" aria-hidden />}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                        </>}
                        <div className="relative px-1 pb-1 pt-1">
                          <SearchIcon
                            className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                            aria-hidden
                          />
                          <Input
                            autoFocus
                            value={workspaceSearchQuery}
                            onChange={(event) => {
                              setWorkspaceSearchQuery(event.target.value);
                              workspaceListRef.current?.scrollTo({ top: 0 });
                            }}
                            onKeyDown={(event) => {
                              if (event.key !== "Escape") {
                                event.stopPropagation();
                              }
                            }}
                            placeholder={t("chat:search_projects")}
                            aria-label={t("chat:search_projects")}
                            className="h-8 pl-8 text-sm shadow-none"
                          />
                        </div>
                        <DropdownMenuSeparator />
                        <DropdownMenuGroup
                          ref={workspaceListRef}
                          className="max-h-48 scroll-fade-y overflow-y-auto overscroll-contain pr-1"
                        >
                          {filteredWorkspaceOptions.length > 0 ? (
                            filteredWorkspaceOptions.map((ws) => (
                              <DropdownMenuItem
                                key={ws.id}
                                onSelect={() =>
                                  handleWorkspacePickerChange(ws.id)
                                }
                              >
                                <WorkspaceIcon
                                  appearance={ws.appearance}
                                  className={PICKER_WORKSPACE_ICON_CLASS}
                                />
                                <span className="min-w-0 flex-1 truncate">
                                  {ws.label}
                                </span>
                                {!pendingStarterPack &&
                                  ws.id === selectedWorkspace && (
                                    <CheckIcon size="1em"
                                      className="ml-auto text-primary"
                                      aria-hidden
                                    />
                                  )}
                              </DropdownMenuItem>
                            ))
                          ) : (
                            <div className="px-2 py-4 text-center text-sm text-muted-foreground">
                              {t("chat:no_projects_found")}
                            </div>
                          )}
                        </DropdownMenuGroup>
                        {selectedWorkTargetId === LOCAL_WORK_TARGET_ID && (
                          <>
                            <DropdownMenuSeparator />
                            <DropdownMenuGroup>
                              <DropdownMenuItem
                                onSelect={handleAddLocalWorkspace}
                              >
                                <FolderOpenIcon size="1em" aria-hidden />
                                {t("chat:pick_locally")}
                              </DropdownMenuItem>
                              {gitlabImportAvailable && (
                                <DropdownMenuItem
                                  onSelect={() => openAddProjectDialog("gitlab")}
                                >
                                  <GitlabBrand className="size-4" aria-hidden />
                                  {t("workspace:gitlab")}
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuSub>
                                <DropdownMenuSubTrigger>
                                  <SparklesIcon size="1em" aria-hidden />
                                  {t("workspace:templates")}
                                </DropdownMenuSubTrigger>
                                <DropdownMenuSubContent className="min-w-56">
                                  <DropdownMenuGroup>
                                    {templatesQuery.noticeKey && (
                                      <p role="status" className="max-w-72 px-2 py-1.5 text-xs text-muted-foreground">
                                        {t(`workspace:${templatesQuery.noticeKey}`, { name: activeSpace.name })}
                                      </p>
                                    )}
                                    {templatesQuery.isLoading && !templatesQuery.presentationData ? (
                                      <DropdownMenuItem disabled>
                                        <SparklesIcon size="1em" aria-hidden />
                                        {t("workspace:loading_starter_packs")}
                                      </DropdownMenuItem>
                                    ) : starterPacks.length === 0 ? (
                                      <DropdownMenuItem disabled>
                                        {t("workspace:starter_packs_unavailable")}
                                      </DropdownMenuItem>
                                    ) : (
                                      starterPacks.map((template) => (
                                        <DropdownMenuItem
                                          key={template.category}
                                          disabled={!templatesQuery.canUseTemplates}
                                          onSelect={() =>
                                            handleStarterPackChange(template)
                                          }
                                        >
                                          <SparklesIcon size="1em" aria-hidden />
                                          <span className="min-w-0 flex-1 truncate">
                                            {template.display_name}
                                          </span>
                                          {pendingStarterPack?.category ===
                                            template.category && (
                                            <CheckIcon size="1em"
                                              className="ml-auto text-primary"
                                              aria-hidden
                                            />
                                          )}
                                        </DropdownMenuItem>
                                      ))
                                    )}
                                    {templatesQuery.isError && templatesQuery.canRefresh && (
                                      <DropdownMenuItem onSelect={(event) => {
                                        event.preventDefault();
                                        void templatesQuery.refresh();
                                      }}>{t('common:retry')}</DropdownMenuItem>
                                    )}
                                  </DropdownMenuGroup>
                                </DropdownMenuSubContent>
                              </DropdownMenuSub>
                            </DropdownMenuGroup>
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                    {canWorkInNewWorktree && (
                      <label
                        htmlFor="new-chat-worktree"
                        className="ml-2 flex h-8 shrink-0 cursor-pointer items-center gap-2 rounded-md px-1.5 text-sm font-normal text-muted-foreground hover:text-foreground"
                      >
                        <Checkbox
                          id="new-chat-worktree"
                          checked={workInNewWorktree}
                          onCheckedChange={(checked) =>
                            setWorkInNewWorktree(checked === true)
                          }
                        />
                        <span>{t("chat:work_in_new_worktree")}</span>
                      </label>
                    )}
                  </div>
                </section>
              </div>
            </div>

            <div
              data-new-chat-composer-anchor
              className="relative mx-auto w-full max-w-3xl shrink-0"
            >
              {noProjectError && <p role="alert" className="mb-2 text-xs text-destructive">{noProjectError}</p>}
              {pendingStarterPack && selectedStarterPackUnavailable && (
                <Alert className="mb-2">
                  <TriangleAlertIcon size="1em" aria-hidden />
                  <AlertTitle>{t('workspace:selected_starter_pack_unavailable')}</AlertTitle>
                  <AlertDescription className="flex flex-col items-start gap-2">
                    <p>{t('workspace:selected_starter_pack_unavailable_description', {
                      template: pendingStarterPack.label, name: activeSpace.name,
                    })}</p>
                    <Button variant="outline" size="sm" onClick={() => setIsProjectMenuOpen(true)}>
                      {t('workspace:choose_another_project')}
                    </Button>
                  </AlertDescription>
                </Alert>
              )}
              {pendingStarterPack && templatesQuery.noticeKey && (
                <div role="status" className="mb-2 flex items-center justify-between gap-2 px-2 text-xs text-muted-foreground">
                  <span>{t(`workspace:${templatesQuery.noticeKey}`, { name: activeSpace.name })}</span>
                  {templatesQuery.canRefresh && templatesQuery.isError && (
                    <Button variant="ghost" size="sm" onClick={() => void templatesQuery.refresh()}>{t('common:retry')}</Button>
                  )}
                </div>
              )}
              {createChatMutation.isError && (
                <p className="mx-auto mb-2 w-full max-w-3xl px-2 text-center text-xs text-destructive">
                  {createChatMutation.error instanceof Error
                    ? createChatMutation.error.message
                    : t("chat:failed_create_chat")}
                </p>
              )}
              <ChatInputComposer
                onSubmit={handleSubmit}
                onStop={NOOP}
                isBusy={createChatMutation.isPending || noProjectPending}
                submissionBlocked={!submissionOwner.enabled || starterPackSubmissionBlocked}
                chat={placeholderChat}
                llms={llms}
                canUseLlms={canUseLlms}
                canRefreshLlms={canRefreshLlms}
                onRefreshLlms={refreshLlms}
                isRefreshingLlms={isRefreshingLlms}
                paneId={newChatPaneId ?? undefined}
                runtimeUrlOverride={selectedWorkspaceChatRuntimeUrl}
                scratchpadClaimChatId={retainedScratchpadChatId}
                localPathAttachmentsEnabled={
                  draftWorkspaceOption?.kind !== "ssh"
                }
                onPreferencesChange={setPendingPrefs}
                // An artifact chat can't be incognito: those chats get no artifact tools.
                incognitoControlVariant={artifactIntent ? "none" : "toggle"}
                compact
                prominentInput
                showExpandButton={false}
                fillRequest={composerFill}
                topAccessory={artifactIntent && (
                  <ArtifactIntentPill intent={artifactIntent} onDismiss={() => setArtifactIntent(null)} />
                )}
                inputPlaceholder={
                  artifactIntent
                    ? t(artifactIntent.mode === "create"
                      ? `chat:artifact_create_placeholder_${artifactIntent.category}`
                      : "chat:artifact_intent_change_placeholder")
                    : draftWorkspaceOption?.isProjectless ? t("settings:pet_prompt_placeholder") : t("chat:new_chat_prompt")
                }
              />
              <div
                ref={setComposerAccessories}
                data-new-chat-composer-accessories
                className="absolute left-0 top-full z-0 w-full px-2 pt-0.5"
              >
                {composerBottomAccessory}
              </div>
            </div>
          </div>
          <div className="min-h-0 overflow-y-auto" style={belowComposerStyle} data-new-chat-below>
            <NewChatActivityCards
              workspaceId={draftWorkspaceId}
              runtimeUrl={selectedWorkspaceChatRuntimeUrl}
              enabled={canLoadWorkspaceChats}
              isRemote={draftWorkspaceOption?.kind === "ssh"}
              onOpenChat={handleOpenActivityChat}
            />
            {/* Scheduled under Jump back in. */}
            <div className="mx-auto mb-1 mt-8 flex w-full max-w-3xl flex-col gap-3 px-2 sm:flex-row" data-new-chat-cards>
            {/* .home-united hides the card when Scheduled does not show. */}
            <div className="home-united min-w-0 flex-1">
              <div className="h-full overflow-hidden rounded-xl border border-border/30 bg-card/40">
                <NewChatScheduledTasks
                  workspaceId={draftWorkspaceId}
                  runtimeUrl={selectedWorkspaceChatRuntimeUrl}
                  enabled={canLoadWorkspaceChats}
                  embedded
                />
              </div>
            </div>
            </div>
          </div>
        </div>
      </div>

      {chatModeEnabled && hasMountedHostedChat && (
        <div
          aria-hidden={!isHostedChatMode}
          className={cn(
            "absolute inset-0 flex h-full min-h-0 bg-background",
            "transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none",
            isHostedChatMode
              ? "translate-y-0 opacity-100"
              : "pointer-events-none -translate-y-1 opacity-0",
          )}
        >
          {/* Hosted chat mode is a Cairnly Cloud feature. */}
          <CairnlyCloudGate>
            <ChatWebview
              webClientUrl={webClientUrl}
              onSwitchToCode={handleSwitchToCodeMode}
              onOpenSettings={handleOpenDesktopSettings}
            />
          </CairnlyCloudGate>
        </div>
      )}
    </div>
  );

  if (tab) return page;

  if (newChatPaneId && draftWorkspaceId) {
    return (
      // Keyed per project like a chat pane: moving to another project's new
      // chat restores that project's side panel, full screen or not, instead
      // of carrying this one's workbench and chat tabs over.
      <ConversationMiniDock
        key={`${newChatPaneId}:${draftWorkspaceId}`}
        paneId={newChatPaneId}
        workspaceId={draftWorkspaceId}
        chatId={NEW_CHAT_SIDE_PANEL_CHAT_ID}
        renderChatPanel={() => page}
      />
    );
  }

  return page;
}
