import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownIcon, CircleAlertIcon, InfoIcon, WifiOffIcon } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { observeElementOffset, observeElementRect, useVirtualizer } from '@tanstack/react-virtual';
import { Marker, MarkerContent } from '@/ui/marker';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScrollerScrollable,
} from '@/ui/message-scroller';
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from '@/ui/hover-card';
import { ChatLoadState } from './chat-load-state';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import {
  useRuntimeUrlForWorkspace,
  useWorkspacePath,
} from '@/providers/host-state-provider';
import {
  useChatSummary,
  useStreamingMessages,
  useStreamingStatus,
  usePendingApproval,
  useQueuedPrompts,
  useQueueHeld,
  useSteeringPrompts,
} from '@/features/chat/hooks/use-stream-state';
import { useChatHydration } from '@/features/chat/hooks/use-chat-hydration';
import { useComposerChat } from '@/features/chat/hooks/use-composer-chat';
import { getTranscriptRowKey } from '@/features/chat/state/chat-stream-store';
import { ApprovalSheet } from './approval-sheet';
import { ChatPanelHeader } from './chat-panel-header';
import { useHandoff } from '@/features/handoff/HandoffProvider';
import {
  COMPLETION_RESIZE_LOCK_FALLBACK_MS,
  shouldAdjustVirtualScrollForSizeChange,
} from './chat-scroll-behavior';
import { initialScrollOffsetFor, recallChatScroll } from './chat-scroll-memory';
import { useTranscriptScroll } from './use-transcript-scroll';
import { OLDER_HISTORY_PREFETCH_ROWS, useOlderHistory } from './use-older-history';
import { chatStreamKey } from '@/features/chat/state/chat-stream-store';
import { ComposerGitIsland } from './composer-git-island';
import { ComposerBanner, ComposerBannerStack } from '../composer-banner';
import { useGitResource } from '@/features/git/hooks/use-git-resource';
import { useComposerScrollRest } from './use-composer-scroll-rest';
import { useRendererPreferencesStore } from '@/state/preferences-store';
import { useComposerDockRef } from './composer-dock';
import { ChatDetailsCard } from './chat-details-card';
import { useChatDetailsVisibility } from '@/state/chat-details-store';
import { useChatUiStore } from '@/chat-dock/chat-ui-store';
import { sidePanelStartsOpen } from '@/chat-dock/side-panel-start';
import { GLASS_CHIP_CLASS } from '@/ui/menu-surface';
import { cn } from '@/lib/utils';
import { AgentsStrip } from './agents-strip';
import { isTaskNotification, regenerableUserMessageId, wakeupUpdateSummaries } from '../../lib/task-wakeup';
import { MessageTimelineRail } from './message-timeline-rail';
import { conversationDateLabel, conversationDateMarkers } from '../../lib/conversation-dates';
import { useChatOperations } from '@/features/chat/hooks/use-chat-operations';
import {
  closeChatPanel,
  openArtifactInPane,
  openTaskInPane,
  openUrlInBrowserPane,
  showPaneTool,
  toggleToolsPanel,
  togglePaneTool,
} from '@/chat-dock/dock-actions';
import { useHistoryBefore } from '@/features/chat/hooks/use-stream-state';
import { fetchChatWindow } from '@/lib/chat-hydration';
import { desktopStreamManager } from '@/lib/desktop-stream-manager';
import { useRenderTrace } from '@/lib/render-trace';
import { compactChat, updateChat } from 'cairnly-runtime-bindings/api';
import { queryKeys } from '@/lib/query-keys';
import { useStoreLlms } from '@/features/chat/hooks/use-llm-registry';
import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';
import { getElectronAPI } from '@/lib/rpc';
import type { RemoteWorkspaceWithStatus } from '@/lib/rpc';
import { MessageBubble } from '../message-bubble/message-bubble';
import { StreamingMessageBubble } from '../message-bubble/streaming-message-bubble';
import {
  buildAssistantWorkDurations,
  latestReplyMessageId,
  latestResumableTurn,
  latestTurnError,
  repeatsTurnError,
} from '../message-bubble/assistant-message-layout';
import { ChatSessionProvider } from '@/features/chat/providers/chat-session-context';
import { ChatInputComposer } from '../chat-input-composer';
import { PlanComposerPill } from './plan-composer-pill';
import { GoalComposerPill } from './goal-composer-pill';
import { buildTimeDividers, TimeDividerLine } from './time-dividers';
import type { ScratchComposerSubmission } from '../../scratchpad/composer-scratchpad';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import type { ComposerPreferences, FollowUp, SteerQueuedPromptResult } from 'cairnly-runtime-bindings/types';
import { useDefaults } from '@/features/settings/lib/defaults-store';
import { petComposerPreferences } from '@/features/settings/lib/permission-mode';
import { useActiveChatStore } from '@/state/active-chat-store';
import { useMcpAppPanelStore } from '@/features/chat/state/mcp-app-panel-store';
import { deleteChatWithUiCleanup } from '@/features/chat/delete-chat-with-cleanup';
import { RemoteWorkspaceConnectionNotice } from '@/features/workspace/components/RemoteWorkspaceConnectionNotice';
import { MrChatStarter } from '@/features/mr-hub/components/MrChatStarter';
import { MrChatPendingActionRunner } from '@/features/mr-hub/components/MrChatPendingActionRunner';
import { MrChatSummaryFollowups } from '@/features/mr-hub/components/MrChatSummaryFollowups';
import {
  type MrChatAction,
  type MrChatContext,
} from '@/features/mr-hub/lib/mr-chat-context';
import { useMrChatContext } from '@/features/mr-hub/hooks/use-mr-chat-context';
import { mrEmptyStateActions } from '@/features/mr-hub/lib/mr-agent-prompts';
import { runMrChatAction } from '@/features/mr-hub/lib/mr-chat-dispatcher';
import { ModelFallbackCard } from '../message-bubble/model-fallback-card';
import { RateLimitWaitCard } from '../message-bubble/rate-limit-wait-card';
import { networkWaitingLabel, useNetworkOnline } from '../../hooks/use-network-online';
import { usePromptSuggestion } from '../../hooks/use-prompt-suggestion';
import { useSuggestNextPrompt } from '@/features/settings/lib/transcript-preferences';
import { LlmRetryFailureNotice } from './llm-retry-failure-notice';
import { WorkingStatus } from './working-status';
import { chatErrorMessage } from '@/features/chat/lib/chat-error';
import type { InitialChatSubmission } from '../../composer/initial-chat-submission';
import { isCoordinatorProgressMessage } from '@/features/manager/coordinator-progress-message';
import { endsInBackgroundTurn, quietManagerMessageIds } from '@/features/manager/manager-turns';

type ChatShellProps = {
  chatId: string;
  workspaceId: string;
  initialFiles?: readonly File[];
  initialFilesKey?: string | null;
  onInitialFilesAttached?: () => void;
  initialSubmission?: InitialChatSubmission;
  /** Hide the full chat title bar on compact or auxiliary surfaces. */
  showHeader?: boolean;
  /** Hide the large suggestion screen while keeping the composer available. */
  showEmptyState?: boolean;
  /** A surface-specific introduction in place of worker chat suggestions. */
  emptyState?: import('react').ReactNode;
  /** A surface's own details card, in place of the project chat's. */
  detailsCard?: import('react').ReactNode;
  /** For a surface with its own header, which shows the details toggle. */
  onDetailsChange?: (open: boolean, toggle: () => void) => void;
  /**
   * The conversation pane this ChatShell is hosted inside. When provided,
   * per-pane tool toggles (terminal, git diffs) drive the pane's mini-dock.
   * When omitted, those toggles are no-ops — used for non-paneled mounts
   * (e.g. very early bootstrap or test harnesses).
   */
  paneId?: string;
  /**
   * Pane whose workbench this chat's links open in, when it differs from
   * `paneId` — a chat hosted as a full-screen workbench tab has no pane
   * tools of its own but opens same-project files and web links there.
   */
  linkPaneId?: string;
  /** Replaces closing the pane, e.g. to close the workbench tab hosting this chat. */
  onClose?: () => void;
};

function getCompactionSummary(message: StructuredMessage): string {
  const summary = message.metadata?.summary;
  if (typeof summary === 'string' && summary.trim()) {
    return summary.trim();
  }
  return message.content.replace(/^\[compacted\]\s*/, '').trim();
}

function getCompactionLabel(message: StructuredMessage, t: (key: string, options?: Record<string, unknown>) => string): string {
  const seq = message.metadata?.segment_seq;
  const segment =
    typeof seq === 'number'
      ? ` · ${t('segment_label', { segment: seq })}`
      : '';
  const active = message.metadata?.segment_is_active === true
    ? ` · ${t('active')}`
    : '';
  return `${t('conversation_compacted')}${segment}${active}`;
}

function ChatScopedNotice({
  message,
  onDismiss,
  dismissLabel,
}: {
  message: string | null | undefined;
  onDismiss?: () => void;
  dismissLabel: string;
}) {
  if (!message) return null;
  return (
    <ComposerBanner
      variant="error"
      icon={<CircleAlertIcon aria-hidden />}
      onDismiss={onDismiss}
      dismissLabel={dismissLabel}
    >
      {message}
    </ComposerBanner>
  );
}

function isDuplicateChatScopedNoticeMessage(
  message: StructuredMessage,
  streamError: string | null | undefined,
): boolean {
  return Boolean(streamError && message.role === 'status' && message.content === streamError);
}

export function ChatShell(props: ChatShellProps) {
  // The provider supplies structure, scroll-state attributes and the jump
  // button. Following, turn anchoring and per-chat position memory are owned
  // by useTranscriptScroll, which can see the virtualized rows the primitive
  // cannot, so the primitive's own auto-scroll stays off.
  return (
    <MessageScrollerProvider
      key={props.chatId}
      defaultScrollPosition="end"
    >
      <ChatShellContent {...props} />
    </MessageScrollerProvider>
  );
}

function ChatShellContent({
  chatId,
  workspaceId,
  paneId,
  initialFiles,
  initialFilesKey,
  onInitialFilesAttached,
  initialSubmission,
  showHeader = true,
  detailsCard,
  onDetailsChange,
  showEmptyState = true,
  emptyState,
  linkPaneId = paneId,
  onClose,
}: ChatShellProps) {
  const { t, i18n } = useTranslation('chat');
  const { t: te } = useTranslation('errors');
  useRenderTrace('ChatShell');
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const mrHandoff = useMrChatContext(workspaceId, chatId, runtimeUrl);
  const navigate = useNavigate();
  const workspacePath = useWorkspacePath();
  const persistedChat = useChatSummary(workspaceId, chatId);
  const defaults = useDefaults();
  const { data: workspaceList = [] } = useWorkspaces();
  const isProjectless = workspaceList.find((workspace) => workspace.id === workspaceId)?.is_projectless === true;
  // The main window's hand-off; the Pet's ghost pane never offers it.
  const handoff = useHandoff();
  const canHandOff = handoff?.canHandOff(workspaceId) === true && paneId !== 'ghost-mode';
  const openHandoff = useCallback(() => handoff?.openHandoff(workspaceId, chatId), [chatId, handoff, workspaceId]);
  // Derived from the stored preferences alone, so they keep their identity
  // while each agent step replaces the rest of the record.
  const persistedPreferences = persistedChat?.composer_preferences ?? null;
  const petPreferences = useMemo(
    () => persistedPreferences && (isProjectless || paneId === 'ghost-mode')
      ? petComposerPreferences(persistedPreferences, defaults)
      : null,
    [defaults, isProjectless, paneId, persistedPreferences],
  );
  const chat = useMemo(
    () => persistedChat && petPreferences
      ? { ...persistedChat, composer_preferences: petPreferences }
      : persistedChat,
    [persistedChat, petPreferences],
  );
  const composerChat = useComposerChat(chat);
  const managementOnly = chat?.metadata?.cairnly_internal_purpose === 'manager';
  const streamTarget = useMemo(
    () => runtimeUrl ? { workspaceId, runtimeUrl, chatId } : null,
    [chatId, runtimeUrl, workspaceId],
  );
  const { llms, canUseLlms, canRefreshLlms, refreshLlms, isRefreshing: isRefreshingLlms } = useStoreLlms(
    runtimeUrl,
    chat?.composer_preferences.incognito === true,
    workspaceId,
  );
  const {
    data: storedRemoteWorkspaceList = [],
    isFetched: storedRemoteWorkspacesLoaded,
  } = useQuery<RemoteWorkspaceWithStatus[]>({
    queryKey: queryKeys.remoteWorkspaces(),
    queryFn: () => getElectronAPI().listRemoteWorkspaces(),
    staleTime: 60_000,
  });
  const remoteWorkspaceList = storedRemoteWorkspaceList;
  const remoteWorkspacesLoaded = storedRemoteWorkspacesLoaded;

  const selectedRemoteWorkspace = useMemo(
    () => remoteWorkspaceList.find((workspace) => workspace.id === workspaceId) ?? null,
    [remoteWorkspaceList, workspaceId],
  );
  const gitStatusEnabled = !managementOnly && remoteWorkspacesLoaded
    && (!selectedRemoteWorkspace || selectedRemoteWorkspace.connected === true);
  // The git island's own status query (shared cache, no extra read): a chat
  // whose folder is not a repository has no island, and its composer is T3
  // Code's resting one: one row, no mode and model row. Until the status is
  // known it keeps the full card.
  const gitStatus = useGitResource(workspaceId, 'status', gitStatusEnabled, 60_000).data;
  const composerResting = managementOnly || (gitStatus != null && gitStatus.is_repo !== true);

  // SSH details for the chat's workspace, if it's a remote one. Drives the
  // `OpenInMenu` to launch editors via `--remote ssh-remote+...` shapes
  // and to hide Finder / Sublime which can't open remote paths.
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
  const isRemoteWorkspace = useMemo(
    () => remoteWorkspaceList.some((workspace) => workspace.id === workspaceId),
    [remoteWorkspaceList, workspaceId],
  );

  // Self-hydrate. Runs on mount regardless of how this ChatShell was reached —
  // routed URL, dock split, sidebar click, deep link. Idempotent across panes
  // for the same chatId.
  const hydration = useChatHydration(workspaceId, chatId, runtimeUrl);

  // Renderer-side stream state (no IPC on streaming hot path). Narrow
  // selector — re-renders only when the chat record's reference actually
  // changes (gated upstream in chat-stream-store).
  const { messages, streamingMessageId } = useStreamingMessages(workspaceId, chatId);
  const {
    isStreaming,
    error: streamError,
    errorInfo: streamErrorInfo,
    llmRetryStatus,
    turnStartedAt,
  } = useStreamingStatus(workspaceId, chatId);
  const [dismissedStreamError, setDismissedStreamError] = useState<string | null>(null);
  useEffect(() => {
    if (!streamError) setDismissedStreamError(null);
  }, [streamError]);
  const visibleStreamError = streamError && streamError !== dismissedStreamError ? streamError : null;
  const visibleStreamErrorText = visibleStreamError
    ? chatErrorMessage(visibleStreamError, streamErrorInfo, te)
    : null;
  // Space Assistant speaks only when it publishes: worker updates and background
  // turns that said nothing stay out of the conversation; the board shows them.
  const quietManagerIds = useMemo(
    () => (managementOnly ? quietManagerMessageIds(messages) : null),
    [messages, managementOnly],
  );
  const displayedMessages = useMemo(
    () => messages.filter(
      (message, index) =>
        message.role !== 'plan'
        && !isTaskNotification(message)
        && !isDuplicateChatScopedNoticeMessage(message, streamError)
        && !repeatsTurnError(message, messages[index - 1])
        && !(managementOnly && isCoordinatorProgressMessage(message))
        && !quietManagerIds?.has(message.id),
    ),
    [messages, streamError, managementOnly, quietManagerIds],
  );
  const quietBackgroundTurn = Boolean(quietManagerIds) && isStreaming && endsInBackgroundTurn(messages);
  // A failure on the newest turn reads on that turn, with its own Retry; the
  // chat banner and the retry notice's button would only repeat it.
  const errorShownOnTurn = useMemo(() => latestTurnError(displayedMessages), [displayedMessages]);
  const retryableUserMessageId = useMemo(() => regenerableUserMessageId(messages), [messages]);
  // Retain hidden notification details for wakeup markers in older transcripts.
  const wakeupUpdates = useMemo(() => wakeupUpdateSummaries(messages), [messages]);
  const networkOnline = useNetworkOnline();
  const waitingForNetwork = networkWaitingLabel(networkOnline, isStreaming);
  const exhaustedRetryStatus = llmRetryStatus?.exhausted ? llmRetryStatus : null;
  const assistantWorkDurations = useMemo(
    () => buildAssistantWorkDurations(displayedMessages),
    [displayedMessages],
  );
  // The day, or the time after a gap, above a user message, as a chat app
  // shows it: the same moments the agent is told the time.
  const timeDividers = useMemo(() => buildTimeDividers(displayedMessages), [displayedMessages]);
  const pendingApproval = usePendingApproval(workspaceId, chatId);
  const queuedPrompts = useQueuedPrompts(workspaceId, chatId);
  const queueHeld = useQueueHeld(workspaceId, chatId);
  const steeringPrompts = useSteeringPrompts(workspaceId, chatId);
  const [planPillActive, setPlanPillActive] = useState(false);
  // Where a collapsed agent question docks, among the composer's accessories.
  const [questionDock, setQuestionDock] = useState<HTMLDivElement | null>(null);

  const chatOps = useChatOperations(workspaceId);
  const queryClient = useQueryClient();
  const conversationVisible = useConversationVisible();

  // The composer and row actions read the chat and its transcript when used.
  // Through refs they keep their identity when a message lands or a step
  // reports usage (which replaces the chat record), so neither the composer
  // nor the rows re-render for it.
  const chatRef = useRef(chat);
  const messagesRef = useRef(messages);
  useLayoutEffect(() => {
    chatRef.current = chat;
    messagesRef.current = messages;
  }, [chat, messages]);

  // Preference writes land in order, and a send waits for them: the runtime
  // builds each turn from the chat's stored preferences, not the ones sent
  // with the prompt.
  const preferenceWrites = useRef<Promise<void>>(Promise.resolve());
  const handlePreferencesChange = useCallback((prefs: ComposerPreferences): Promise<void> => {
    if (!runtimeUrl || !workspaceId) return Promise.resolve();
    // Optimistic update FIRST so sibling UI, empty-state prompts, and any
    // non-composer actions see the selected mode before the server roundtrip.
    // Merged into the live record rather than the last render's, which a
    // step's usage may have replaced since.
    const current = streamTarget ? desktopStreamManager.getState(streamTarget).chat : null;
    if (current && streamTarget) {
      desktopStreamManager.updateChat(streamTarget, { ...current, composer_preferences: prefs });
    }
    const write = preferenceWrites.current.then(async () => {
      try {
        const updatedChat = await updateChat(runtimeUrl, workspaceId, chatId, { composerPreferences: prefs });
        if (streamTarget) desktopStreamManager.updateChat(streamTarget, updatedChat);
      } catch (err) {
        // Persistence failed but the optimistic value is still in place. The
        // next time the chat is refetched (or the user reloads) it will
        // reconcile against the server. We don't surface this to the UI
        // because slash-command mode flips are cheap and user-driven; if
        // the user really did intend the change, they'll see it stick on
        // the next legitimate write.
        console.warn('[chat-shell] persisting composer prefs failed', err);
      }
    });
    preferenceWrites.current = write;
    return write;
  }, [chatId, runtimeUrl, streamTarget, workspaceId]);

  // The composer saves a changed preference without waiting, and a Pet or
  // no-project chat is shown with the default model and mode where it has
  // none stored (petComposerPreferences). So a send first lets pending saves
  // land, then stores what the chat showed if the stored preferences differ.
  const storeShownPreferences = useCallback(async (shown: ComposerPreferences) => {
    await preferenceWrites.current;
    const stored = streamTarget ? desktopStreamManager.getState(streamTarget).chat?.composer_preferences : null;
    if (!stored || (stored.llm_id === shown.llm_id && stored.mode === shown.mode
      && Boolean(stored.auto_mode) === Boolean(shown.auto_mode)
      && (stored.thinking_level ?? null) === (shown.thinking_level ?? null))) return;
    await handlePreferencesChange({ ...stored, llm_id: shown.llm_id, mode: shown.mode,
      auto_mode: shown.auto_mode, thinking_level: shown.thinking_level });
  }, [handlePreferencesChange, streamTarget]);

  // Local variants state
  const [variantsByMessageId, setVariantsByMessageId] = useState<Record<string, StructuredMessage[]>>({});
  const setMcpAppTarget = useMcpAppPanelStore((state) => state.setTarget);

  // Scroll state for sibling UI (Working-space reserve, jump button). The
  // behavior itself lives in useTranscriptScroll below.
  const { end: canScrollToEnd } = useMessageScrollerScrollable();
  const isAtBottom = !canScrollToEnd;
  const messageScrollerViewportId = useId();
  // T3's minimizing composer: a scroll back through the chat rests it to one
  // row until the transcript is at its end again or the reader turns to it.
  // A chat outside git rests it for good already.
  const composerMinimize = useRendererPreferencesStore((state) => state.appearance.composerMinimize);
  const composerScrollRest = useComposerScrollRest({
    viewportId: messageScrollerViewportId,
    atEnd: isAtBottom,
    enabled: composerMinimize && !composerResting,
  });
  // Where this chat was left last time; replayed after the rows mount.
  const scrollMemoryKey = chatStreamKey(workspaceId, chatId);
  const [recalledScroll] = useState(() => recallChatScroll(scrollMemoryKey));
  // The newest reply's likely next prompt, which the empty composer offers
  // while the chat is shown and idle, with no prompt queued to run next.
  const suggestNextPrompt = useSuggestNextPrompt();
  const replyMessageId = useMemo(() => latestReplyMessageId(displayedMessages), [displayedMessages]);
  const promptSuggestion = usePromptSuggestion(
    streamTarget,
    replyMessageId,
    suggestNextPrompt && !isStreaming && conversationVisible && queuedPrompts.length === 0,
  );

  // Working-status space: after a turn ends we keep the indicator's box
  // reserved (so the composer doesn't jump), then collapse it once the user
  // scrolls up. `isAtBottomRef` lets the stream-end effect read the latest
  // pinned state without re-subscribing on every scroll.
  const [reserveWorkingSpace, setReserveWorkingSpace] = useState(false);
  const isAtBottomRef = useRef(isAtBottom);
  useEffect(() => {
    isAtBottomRef.current = isAtBottom;
    if (!isAtBottom) setReserveWorkingSpace(false);
  }, [isAtBottom]);
  // Chronological list of user-message contents — feeds the composer's
  // terminal-style ↑/↓ history navigation. Oldest first so the composer
  // treats `length - 1` as "most recent prompt".
  //
  // Two-stage memo to keep this cheap in long streaming sessions:
  //   1. Count user messages (cheap reduce). This signature is stable
  //      across assistant streaming chunks, which update streaming content
  //      without adding/removing user rows mid-stream.
  //   2. Derive the array only when that count or chat id changes. The chat
  //      id matters because dock panes can be reused for another chat with
  //      the same prompt count. We also dedupe consecutive identical prompts
  //      (retry pattern) and cap the tail at HISTORY_LIMIT — older prompts
  //      are still reachable via the timeline rail, and the composer's job
  //      is short-term recall.
  const userMessageCount = useMemo(
    () => messages.reduce((n, m) => (m.role === 'user' ? n + 1 : n), 0),
    [messages],
  );
  const HISTORY_LIMIT = 100;
  const userMessageHistory = useMemo(() => {
    const out: string[] = [];
    for (const m of messages) {
      if (m.role !== 'user') continue;
      if (managementOnly && isCoordinatorProgressMessage(m)) continue;
      if (typeof m.content !== 'string' || m.content.length === 0) continue;
      if (out.length > 0 && out[out.length - 1] === m.content) continue; // dedupe consecutive
      out.push(m.content);
    }
    return out.length > HISTORY_LIMIT ? out.slice(-HISTORY_LIMIT) : out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId, userMessageCount, managementOnly]);
  // The active turn's user-message timestamp (server-assigned). Durable
  // fallback for the Working… elapsed timer after a reload, when the
  // client-stamped `turnStartedAt` is gone. Absent for a freshly-sent message
  // until its createdAt round-trips. `messages` keeps a stable reference across
  // streaming deltas, so this only recomputes when a row is added/removed.
  const activeTurnCreatedAt = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return messages[i].createdAt ?? null;
    }
    return null;
  }, [messages]);
  const wasStreamingRef = useRef(isStreaming);
  const completingAssistantMessageIdRef = useRef<string | null>(null);
  // Rows of earlier turns paged in above (see useOlderHistory).
  const pagedInRowKeysRef = useRef(new Set<string>());
  const followCompletionToEndRef = useRef(false);
  let justCompletedAssistantMessageId: string | undefined;
  if (wasStreamingRef.current && !isStreaming) {
    for (let index = displayedMessages.length - 1; index >= 0; index -= 1) {
      const message = displayedMessages[index];
      if (message?.role === 'assistant') {
        justCompletedAssistantMessageId = message.id;
        break;
      }
    }
  }
  // Register the transition before useVirtualizer's own layout effects
  // measure the completed row, without mutating refs during render.
  useLayoutEffect(() => {
    if (justCompletedAssistantMessageId) {
      completingAssistantMessageIdRef.current = justCompletedAssistantMessageId;
    } else if (isStreaming && streamingMessageId) {
      completingAssistantMessageIdRef.current = null;
      followCompletionToEndRef.current = false;
    }
  }, [isStreaming, justCompletedAssistantMessageId, streamingMessageId]);
  // Window the transcript inside Message Scroller's viewport. The current
  // @shadcn/react primitive uses React 19 ref-as-prop semantics while Desktop
  // still runs React 18, so resolve the real viewport by its per-instance id
  // instead of passing a ref that React 18 would drop. Dynamic measurement is
  // required for markdown, tool calls, and the in-flight assistant row.
  const virtualizer = useVirtualizer({
    count: displayedMessages.length,
    getScrollElement: () =>
      document.getElementById(messageScrollerViewportId) as HTMLDivElement | null,
    estimateSize: () => 86,
    getItemKey: (index) => {
      const id = displayedMessages[index]?.id;
      return id ? getTranscriptRowKey(workspaceId, chatId, id) : index;
    },
    // Measured sizes and offset from the previous visit, so the very first
    // render already shows the rows the reader left instead of estimates.
    initialMeasurementsCache: recalledScroll?.measurements,
    initialOffset: initialScrollOffsetFor(recalledScroll),
    overscan: 8,
    // A retained pane uses display:none while another Space is active. Those
    // zero-size/offset observations are not a new transcript layout: accepting
    // them evicts its rows (and unfinished annotation editors). Keep the last
    // measured window until the viewport has a real layout again.
    observeElementRect: (instance, onRect) => observeElementRect(instance, (rect) => {
      if (instance.scrollElement?.getClientRects().length) onRect(rect);
    }),
    observeElementOffset: (instance, onOffset) => observeElementOffset(instance, (offset, scrolling) => {
      if (instance.scrollElement?.getClientRects().length) onOffset(offset, scrolling);
    }),
    measureElement: (element, _entry, instance) => {
      if (element.getClientRects().length) return element.getBoundingClientRect().height;
      const index = instance.indexFromElement(element);
      return instance.itemSizeCache.get(instance.options.getItemKey(index)) ?? instance.options.estimateSize(index);
    },
    useAnimationFrameWithResizeObserver: true,
    // Message Scroller reconciles its anchor during layout. Its scroll update
    // can reach TanStack's observer there; React 18 cannot flushSync while that
    // layout is committing. Batch range renders normally, retaining the direct
    // DOM measurement path below for high-frequency streaming updates.
    useFlushSync: false,
    // Streamed markdown changes the final row's height every frame. Let
    // TanStack update the size container and item transforms directly while
    // the visible range is stable instead of re-rendering all of ChatShell.
    directDomUpdates: true,
    directDomUpdatesMode: 'transform',
  });
  // TanStack exposes this resize policy on the instance (rather than its
  // options). Do not let the active assistant row's continuous growth alter
  // scrollTop after the reader has moved within that row.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
    shouldAdjustVirtualScrollForSizeChange({
      isStreamingRow: item.key === (streamingMessageId ? getTranscriptRowKey(workspaceId, chatId, streamingMessageId) : null),
      isCompletingRow:
        item.key === (justCompletedAssistantMessageId ? getTranscriptRowKey(workspaceId, chatId, justCompletedAssistantMessageId) : null)
        || item.key === (completingAssistantMessageIdRef.current ? getTranscriptRowKey(workspaceId, chatId, completingAssistantMessageIdRef.current) : null),
      isPagedInRow: pagedInRowKeysRef.current.has(String(item.key)),
      itemStart: item.start,
      scrollOffset: instance.scrollOffset ?? 0,
      scrollDirection: instance.scrollDirection,
    });

  // shadcn Message Scroller behavior over the virtualized rows: follow the
  // live edge, anchor each new turn near the top while its reply streams into
  // the room below, and reopen every chat where the reader left it.
  const rowKeys = useMemo(() => displayedMessages.map((message) => message.id), [displayedMessages]);
  const dateMarkers = useMemo(() => conversationDateMarkers(displayedMessages, managementOnly), [displayedMessages, managementOnly]);
  const [dateNow, setDateNow] = useState(() => new Date());
  useEffect(() => {
    if (!managementOnly || !conversationVisible) return;
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      const now = new Date();
      setDateNow(now);
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      timer = setTimeout(update, midnight.getTime() - now.getTime() + 100);
    };
    update();
    return () => clearTimeout(timer);
  }, [managementOnly, conversationVisible]);
  const lastUserKey = useMemo(() => {
    for (let index = displayedMessages.length - 1; index >= 0; index -= 1) {
      if (displayedMessages[index]?.role === 'user') return displayedMessages[index]!.id;
    }
    return null;
  }, [displayedMessages]);
  const composerDockRef = useComposerDockRef();
  // The details card is on for every chat. It steps aside only when the pane
  // is too narrow to hold it beside the conversation, or while the side panel
  // is open; the toggle also turns it off for good.
  const sidePanelOpen = useChatUiStore((state) => {
    return sidePanelStartsOpen(chatId ?? '', state.getChatSidePanelState(workspaceId, chatId ?? ''));
  });
  const [chatBodyEl, setChatBodyEl] = useState<HTMLDivElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    if (!chatBodyEl) return;
    // 40rem: below it the card would float over the conversation, not beside it.
    const measure = () => setOverflowing(chatBodyEl.clientWidth < 640);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(chatBodyEl);
    return () => observer.disconnect();
  }, [chatBodyEl]);
  const { open: detailsOpen, toggle: toggleDetails } = useChatDetailsVisibility(
    (managementOnly && !detailsCard) || sidePanelOpen || overflowing,
  );
  useEffect(() => onDetailsChange?.(detailsOpen, toggleDetails), [detailsOpen, onDetailsChange, toggleDetails]);
  const transcript = useTranscriptScroll({
    memoryKey: scrollMemoryKey,
    viewportId: messageScrollerViewportId,
    virtualizer,
    rowKeys,
    lastUserKey,
    userMessageCount,
    isStreaming,
    ready: Boolean(runtimeUrl)
      && Boolean(chat)
      && hydration.state === 'ready'
      && displayedMessages.length > 0,
    visible: conversationVisible,
    recalled: recalledScroll,
  });
  const { scrollToEnd } = transcript;

  // A chat opens with its newest turns; earlier ones page in as the reader
  // nears the first loaded row, once the opening position has settled.
  const historyBefore = useHistoryBefore(workspaceId, chatId);
  const firstVisibleRow = virtualizer.range?.startIndex ?? Number.POSITIVE_INFINITY;
  useOlderHistory({
    target: streamTarget,
    historyBefore,
    nearTop: transcript.settled && firstVisibleRow <= OLDER_HISTORY_PREFETCH_ROWS,
    visible: conversationVisible,
    beforePrepend: transcript.captureNow,
  });
  const firstRowIdRef = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const previousFirst = firstRowIdRef.current;
    firstRowIdRef.current = rowKeys[0];
    const index = previousFirst ? rowKeys.indexOf(previousFirst) : -1;
    for (const id of rowKeys.slice(0, Math.max(0, index))) {
      pagedInRowKeysRef.current.add(getTranscriptRowKey(workspaceId, chatId, id));
    }
  }, [chatId, rowKeys, workspaceId]);

  // Keep following completion only when the reader remained at the live edge.
  // The completed row's virtualizer resize lock stays active through the
  // completion render, then reconciles the end after its final measurement.
  const [, reconcileAfterStream] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    const wasStreaming = wasStreamingRef.current;
    wasStreamingRef.current = isStreaming;
    if (wasStreaming && !isStreaming) {
      followCompletionToEndRef.current = isAtBottomRef.current;
      const frameId = requestAnimationFrame(() => {
        reconcileAfterStream();
        if (followCompletionToEndRef.current && isAtBottomRef.current) {
          scrollToEnd({ behavior: 'auto' });
        }
      });
      const completingId = completingAssistantMessageIdRef.current;
      // The completed-layout callback normally releases the lock. This
      // fallback covers an unmounted row or interrupted completion coordination.
      const fallbackId = window.setTimeout(() => {
        if (completingAssistantMessageIdRef.current === completingId) {
          completingAssistantMessageIdRef.current = null;
          if (followCompletionToEndRef.current && isAtBottomRef.current) {
            scrollToEnd({ behavior: 'auto' });
          }
          followCompletionToEndRef.current = false;
        }
      }, COMPLETION_RESIZE_LOCK_FALLBACK_MS);
      if (isAtBottomRef.current) setReserveWorkingSpace(true);
      return () => {
        cancelAnimationFrame(frameId);
        window.clearTimeout(fallbackId);
      };
    }
    return undefined;
  }, [isStreaming, scrollToEnd]);

  const handleWorkCollapseComplete = useCallback((messageId: string) => {
    // Release after ResizeObserver has consumed the completed message size.
    requestAnimationFrame(() => {
      if (completingAssistantMessageIdRef.current === messageId) {
        completingAssistantMessageIdRef.current = null;
        if (followCompletionToEndRef.current && isAtBottomRef.current) {
          scrollToEnd({ behavior: 'auto' });
        }
        followCompletionToEndRef.current = false;
      }
    });
  }, [scrollToEnd]);

  // Subagents never open the side panel by themselves: their live state shows
  // in the transcript and the Tasks tab, which the reader opens.
  const hasMultipleOpenChats = useActiveChatStore((state) => state.openedChatIds.size > 1);

  const [isCompacting, setIsCompacting] = useState(false);
  const compactionInFlight = useRef(false);
  const handleCompact = useCallback(async (): Promise<boolean> => {
    const chat = chatRef.current;
    if (!streamTarget || !runtimeUrl || !chat) return false;
    if (isStreaming || compactionInFlight.current) {
      return false;
    }
    compactionInFlight.current = true;
    setIsCompacting(true);
    const compactionId = crypto.randomUUID();
    const publish = (event: Parameters<typeof desktopStreamManager.applyCompactionEvent>[1]) => {
      desktopStreamManager.applyCompactionEvent(streamTarget, event);
    };
    publish({ type: 'compaction_started', compaction_id: compactionId, message: t('compact_in_progress') });
    scrollToEnd({ behavior: 'auto' });
    try {
      const result = await compactChat(runtimeUrl, workspaceId, chat.chat_id);
      const record = await fetchChatWindow(runtimeUrl, workspaceId, chat.chat_id);
      desktopStreamManager.hydrateFromRecord(streamTarget, record);
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChatsAll() });
      publish({ type: 'compaction_finished', compaction_id: compactionId, status: result.status,
        message: result.status === 'skipped' ? t('compact_empty') : undefined });
      return true;
    } catch {
      publish({ type: 'compaction_finished', compaction_id: compactionId, status: 'failed',
        message: t('compact_failed') });
      return false;
    } finally {
      compactionInFlight.current = false;
      setIsCompacting(false);
    }
  }, [isStreaming, queryClient, runtimeUrl, scrollToEnd, streamTarget, t, workspaceId]);

  const handleSubmit = useCallback(async (prompt: string, composerPreferences: ComposerPreferences,
    scratchpad?: ScratchComposerSubmission, onAdmitted?: () => void,
    _goal?: unknown, followUp?: FollowUp,
  ) => {
    if (!chatRef.current || !streamTarget || compactionInFlight.current) return false;
    await storeShownPreferences(composerPreferences);
    // A send is an explicit navigation signal: the prompt's row is anchored
    // near the top as soon as it appears, wherever the reader was.
    transcript.armTurnAnchor();
    const result = await desktopStreamManager.send(streamTarget, prompt, composerPreferences, {
      scratchDraftId: scratchpad?.scratchDraftId,
      scratchRefs: scratchpad?.scratchRefs,
      onAdmitted,
      followUp,
    });
    return result.accepted;
  }, [
    storeShownPreferences,
    streamTarget,
    transcript,
  ]);

  const handleEmptySubmit = useCallback((prompt: string) => {
    if (!chat || !streamTarget) return;
    void handleSubmit(prompt, chat.composer_preferences);
  }, [chat, handleSubmit, streamTarget]);

  const handleSteerQueuedPrompt = useCallback(async (queueId: string): Promise<SteerQueuedPromptResult> => {
    if (!streamTarget) return { steered: false, reason: 'unavailable' };
    return desktopStreamManager.steerQueuedPrompt(streamTarget, queueId);
  }, [streamTarget]);

  // Resume carries a stopped, interrupted or cut-off turn on in its own
  // message: no new prompt, and the agent picks up from the work it had done.
  const resumableMessageId = useMemo(
    () => latestResumableTurn(displayedMessages),
    [displayedMessages],
  );
  const handleResume = useCallback((messageId: string) => {
    const chat = chatRef.current;
    if (!chat || !streamTarget) return;
    void desktopStreamManager.send(streamTarget, '', chat.composer_preferences, {
      mode: 'continue',
      parentMessageId: messageId,
    });
  }, [streamTarget]);
  const resumeLatestTurn = useCallback(() => {
    if (resumableMessageId) handleResume(resumableMessageId);
  }, [handleResume, resumableMessageId]);

  const handleRemoveQueuedPrompt = useCallback((queueId: string) => {
    if (!streamTarget) return;
    void desktopStreamManager.removeQueuedPrompt(streamTarget, queueId);
  }, [streamTarget]);

  const handleResumePromptQueue = useCallback(() => {
    if (!streamTarget) return;
    void desktopStreamManager.resumePromptQueue(streamTarget);
  }, [streamTarget]);

  const handleJumpToLatest = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    // Replace the primitive's one-shot jump with ours, which also resumes
    // following the live edge until the reader scrolls away again.
    event.preventDefault();
    scrollToEnd({ behavior: 'smooth' });
  }, [scrollToEnd]);

  const handleRetry = useCallback((messageId: string, llmId?: string) => {
    const chat = chatRef.current;
    if (!chat || !streamTarget) return;
    const messages = messagesRef.current;
    const msgIdx = messages.findIndex((m) => m.id === messageId || m.messageId === messageId);
    if (msgIdx < 0) return;
    // Regenerate rewinds to the prompt that started this message's turn.
    const parentMessageId = regenerableUserMessageId(messages.slice(0, msgIdx + 1));
    const targetMsg = parentMessageId ? messages.find((m) => m.messageId === parentMessageId) : undefined;
    if (!parentMessageId || !targetMsg) return;
    void storeShownPreferences(chat.composer_preferences).then(() => desktopStreamManager.send(
      streamTarget, targetMsg.content, chat.composer_preferences, {
        mode: 'regenerate',
        parentMessageId,
        llmId: llmId ?? null,
      },
    ));
  }, [storeShownPreferences, streamTarget]);

  const handleEdit = useCallback((messageId: string, content: string) => {
    const chat = chatRef.current;
    if (!chat || !streamTarget) return;
    const msg = messagesRef.current.find((m) => m.id === messageId || m.messageId === messageId);
    if (!msg) return;
    void storeShownPreferences(chat.composer_preferences).then(() => desktopStreamManager.send(
      streamTarget, content, chat.composer_preferences, {
        mode: 'edit',
        parentMessageId: msg.messageId ?? msg.id,
      },
    ));
  }, [storeShownPreferences, streamTarget]);

  const handleFork = useCallback(async (messageId: string) => {
    const chat = chatRef.current;
    if (!chat) return;
    try {
      await chatOps.forkChat(chat.chat_id, messageId);
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChatsAll() });
    } catch { /* handled by UX elsewhere */ }
  }, [chatOps, queryClient]);

  const handleCopy = useCallback((text: string) => {
    if (!text) return;
    // navigator.clipboard.writeText returns a Promise that can reject silently
    // in Electron (focus / permission state). Catch and fall back to the legacy
    // textarea trick so a no-op never reaches the user.
    const tryClipboardApi = async () => {
      try {
        await navigator.clipboard?.writeText(text);
        return true;
      } catch {
        return false;
      }
    };
    void tryClipboardApi().then((ok) => {
      if (ok) return;
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '0';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      try { document.execCommand('copy'); } catch { /* noop */ }
      document.body.removeChild(ta);
    });
  }, []);

  const handleOpenMcpApp = useCallback((
    resourceUri: string,
    serverAlias: string,
    toolName: string,
    toolOutput?: string,
    isError?: boolean,
    toolArgs?: string,
  ) => {
    setMcpAppTarget(chatId, { resourceUri, serverAlias, toolName, toolArgs, toolOutput, isError });
    if (paneId) {
      showPaneTool(paneId, 'mcpApp');
    }
  }, [chatId, paneId, setMcpAppTarget]);

  const handleRename = useCallback(
    async (title: string) => {
      if (!runtimeUrl) return;
      const updated = await updateChat(runtimeUrl, workspaceId, chatId, { title });
      if (streamTarget) desktopStreamManager.updateChat(streamTarget, updated);
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChatsAll() });
    },
    [runtimeUrl, workspaceId, chatId, queryClient, streamTarget],
  );

  const handlePin = useCallback(
    async (pinned: boolean) => {
      if (!runtimeUrl) return;
      const updated = await updateChat(runtimeUrl, workspaceId, chatId, { isPinned: pinned });
      if (streamTarget) desktopStreamManager.updateChat(streamTarget, updated);
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChatsAll() });
    },
    [runtimeUrl, workspaceId, chatId, queryClient, streamTarget],
  );

  const handleArchive = useCallback(async () => {
    if (!runtimeUrl) return;
    await deleteChatWithUiCleanup(runtimeUrl, workspaceId, chatId);
    if (streamTarget) desktopStreamManager.clearChat(streamTarget);
    queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChatsAll() });
    navigate({
      to: '/workspace/$workspaceId/chat/new',
      params: { workspaceId },
      replace: true,
    });
  }, [runtimeUrl, workspaceId, chatId, queryClient, navigate, streamTarget]);

  const handleStop = useCallback(() => {
    if (streamTarget) desktopStreamManager.cancel(streamTarget);
  }, [streamTarget]);

  const handleLoadVariants = useCallback(async (messageId: string) => {
    const chat = chatRef.current;
    if (!chat) return;
    try {
      const variants = await queryClient.fetchQuery({
        queryKey: queryKeys.chatVariants(runtimeUrl, workspaceId, chat.chat_id, messageId),
        queryFn: () => chatOps.loadVariants(chat.chat_id, messageId),
        staleTime: 60_000,
      });
      setVariantsByMessageId((prev) => ({ ...prev, [messageId]: variants }));
    } catch { /* ignore */ }
  }, [chatOps, queryClient, runtimeUrl, workspaceId]);

  const handleSwitchVariant = useCallback(async (messageId: string) => {
    const chat = chatRef.current;
    if (!chat) return;
    try {
      await chatOps.confirmVariant(chat.chat_id, messageId);
      queryClient.invalidateQueries({
        queryKey: queryKeys.chatVariants(runtimeUrl, workspaceId, chat.chat_id, messageId),
      });
      // Reload the chat to get the updated message list
      if (runtimeUrl) {
        const record = await fetchChatWindow(runtimeUrl, workspaceId, chat.chat_id);
        if (streamTarget) desktopStreamManager.hydrateFromRecord(streamTarget, record);
      }
    } catch { /* ignore */ }
  }, [chatOps, queryClient, runtimeUrl, workspaceId, streamTarget]);

  const latestForkMessageId = displayedMessages[displayedMessages.length - 1]?.id ?? chatId;
  // The virtualizer wakes ChatShell as the streaming row grows. Keep every
  // header action stable so ChatPanelHeader's memo boundary holds and its
  // custom-titlebar effect does not republish global shell state per resize.
  const chatPanelActions = useMemo(() => ({
    toggleTasks: paneId ? () => togglePaneTool(paneId, 'tasks') : undefined,
    forkLatest: managementOnly ? undefined : () => void handleFork(latestForkMessageId),
    splitView: managementOnly ? undefined : () => {
      if (paneId) toggleToolsPanel(paneId);
    },
    closePane: onClose ?? (paneId ? () => closeChatPanel(paneId) : undefined),
  }), [handleFork, latestForkMessageId, managementOnly, onClose, paneId]);

  // The virtualizer re-renders ChatShell whenever the growing streaming row is
  // measured. ChatInputComposer is intentionally memoized, but an inline React
  // element here used to change an accessory's identity on every measurement
  // and wake the entire Lexical/Radix composer subtree. Retain the element until
  // one of the accessory's own inputs actually changes; subscribed children
  // still update independently through their stores and local state.
  const composerTopAccessory = useMemo(() => (
    <>
      <WorkingStatus
        workspaceId={workspaceId}
        chatId={chatId}
        active={isStreaming && !quietBackgroundTurn}
        reserved={reserveWorkingSpace}
        turnStartedAt={turnStartedAt}
        startedAtIso={activeTurnCreatedAt}
      />
      <ComposerBannerStack>
      {!managementOnly && <PlanComposerPill
        workspaceId={workspaceId}
        chatId={chatId}
        paneId={paneId}
        // The plan may still change while the agent is streaming. A pending
        // approval is the stronger interrupt, so it keeps the pill hidden.
        hidden={Boolean(pendingApproval) || isStreaming}
        onActiveChange={setPlanPillActive}
      />}
      {waitingForNetwork && (
        <ComposerBanner variant="warning" priority="activity" icon={<WifiOffIcon aria-hidden />}>
          {waitingForNetwork}
        </ComposerBanner>
      )}
      <LlmRetryFailureNotice
        status={exhaustedRetryStatus}
        retryLabel={t('retry')}
        onRetry={retryableUserMessageId && !errorShownOnTurn
          ? () => handleRetry(retryableUserMessageId)
          : undefined}
      />
      <ChatScopedNotice
        message={exhaustedRetryStatus || (visibleStreamError && visibleStreamError === errorShownOnTurn)
          ? null
          : visibleStreamErrorText}
        dismissLabel={t('close')}
        onDismiss={streamError ? () => setDismissedStreamError(streamError) : undefined}
      />
      <RemoteWorkspaceConnectionNotice
        workspaceId={workspaceId}
        context="existing-chat"
        paneId={paneId}
      />
      {!waitingForNetwork && llmRetryStatus?.switchingModel && (
        <ModelFallbackCard message={llmRetryStatus.message} seconds={llmRetryStatus.waitSeconds} onStop={handleStop} />
      )}
      {!waitingForNetwork && llmRetryStatus?.rateLimit && (
        <RateLimitWaitCard rateLimit={llmRetryStatus.rateLimit} t={t} onStop={handleStop} />
      )}
      </ComposerBannerStack>
    </>
  ), [
    activeTurnCreatedAt,
    managementOnly,
    chatId,
    exhaustedRetryStatus,
    llmRetryStatus,
    waitingForNetwork,
    handleRetry,
    handleStop,
    isStreaming,
    paneId,
    pendingApproval,
    quietBackgroundTurn,
    reserveWorkingSpace,
    retryableUserMessageId,
    streamError,
    t,
    turnStartedAt,
    visibleStreamErrorText,
    workspaceId,
  ]);

  // Under the composer: the branch the next message works on (T3 Code's
  // context strip). The Space and project are in the sidebar and header.
  const projectLabel = isProjectless ? null : workspaceList.find((w) => w.id === workspaceId)?.label ?? null;
  const projectAppearance = isProjectless ? null : workspaceList.find((w) => w.id === workspaceId)?.appearance ?? null;
  // The details card opens the side panel's diff and tasks.
  const reviewProjectChanges = useCallback(() => {
    if (paneId) showPaneTool(paneId, 'git');
  }, [paneId]);
  const openProjectTask = useCallback((taskId: string) => {
    if (paneId) openTaskInPane(paneId, taskId);
  }, [paneId]);
  const openProjectTasks = useCallback(() => {
    if (paneId) showPaneTool(paneId, 'tasks');
  }, [paneId]);
  const openChatArtifact = useCallback((artifactId: string) => {
    if (paneId) openArtifactInPane(paneId, artifactId);
  }, [paneId]);
  const openSourceUrl = useCallback((url: string) => {
    if (!openUrlInBrowserPane(paneId, url)) void getElectronAPI().openExternalUrl(url);
  }, [paneId]);
  const composerRunContext = useMemo(() => (
    <ComposerGitIsland
      compact
      workspaceId={workspaceId}
      enabled={gitStatusEnabled}
      onReviewGit={paneId ? () => showPaneTool(paneId, 'git') : undefined}
    />
  ), [gitStatusEnabled, paneId, workspaceId]);

  const composerInputAccessory = useMemo(() => (
    <>
      {/* Unlike the plan pill this stays up while streaming: a goal taking
          its rounds is exactly when the user needs to see it, and it is the
          only surface that says why turns keep starting on their own. */}
      {!managementOnly && <GoalComposerPill
        workspaceId={workspaceId}
        chatId={chatId}
        isStreaming={isStreaming}
        awaitingApproval={Boolean(pendingApproval)}
      />}
      {/* A collapsed agent question docks here, directly above the input. */}
      <div ref={setQuestionDock} className="contents" data-composer-question-dock />
      {/* Closest to the card, tucked under it: who is working for this chat. */}
      {!managementOnly && <AgentsStrip
        workspaceId={workspaceId}
        chatId={chatId}
        paneId={paneId}
        onToggleTasks={chatPanelActions.toggleTasks}
      />}
    </>
  ), [chatId, chatPanelActions.toggleTasks, isStreaming, managementOnly, paneId, pendingApproval, workspaceId]);

  // The pane's runtime owns availability. Local supervisor health must never
  // hide a remote chat, and a disconnect must not discard saved messages.
  if (!chat || !composerChat) {
    return <ChatLoadState key={runtimeUrl} workspaceId={workspaceId} runtimeUrl={runtimeUrl} hydration={hydration} paneId={paneId} />;
  }

  // Filesystem root of THIS chat's workspace (may differ from host-state's
  // active workspace under split view). Drives file-link resolution.
  const localWorkspaceRoot = workspaceList.find((w) => w.id === workspaceId)?.workspace_root ?? null;
  const chatWorkspaceRoot = localWorkspaceRoot ?? workspacePath ?? null;

  const body = (
    <div className="relative flex h-full min-h-0 flex-col">
      <MrChatPendingActionRunner
        chatId={chatId}
        workspaceId={workspaceId}
        runtimeUrl={runtimeUrl}
        paneId={paneId}
        composerPreferences={chat.composer_preferences}
      />
      {showHeader && (
        <ChatPanelHeader
          workspaceId={workspaceId}
          chatId={chatId}
          workspaceLabel={projectLabel}
          workspaceAppearance={projectAppearance}
          detailsOpen={detailsOpen}
          onToggleDetails={toggleDetails}
          chatTitle={chat?.title ?? 'New chat'}
          isPinned={Boolean(chat?.is_pinned)}
          isStreaming={isStreaming}
          onRenameChat={handleRename}
          onPinChat={handlePin}
          onArchiveChat={managementOnly ? undefined : handleArchive}
          onForkChat={chatPanelActions.forkLatest}
          onHandOffChat={canHandOff && !managementOnly ? openHandoff : undefined}
          onSplitView={chatPanelActions.splitView}
          // Its own pane, or the one hosting it as a full-screen tab.
          fullScreenPaneId={linkPaneId}
          // Resolve the path for THIS chat's workspace (may differ from
          // host-state's active workspace when multiple chat panels are open).
          // Only a local project has one: an SSH project opens through
          // workspaceSsh, and while its host is offline nothing local applies.
          workspacePath={isProjectless || managementOnly ? null : localWorkspaceRoot}
          workspaceSsh={workspaceSsh}
          onClosePane={hasMultipleOpenChats ? chatPanelActions.closePane : undefined}
        />
      )}

      {/* Scrollable message area — wrapped in a relative container so the
          left-edge timeline rail can sit absolutely without scrolling away.
          It runs on under the glass composer below (composer-dock.ts), which
          is why its end is padded by the composer's height. */}
      <div
        className="relative -mb-(--composer-dock-height,0px) flex min-h-0 flex-1 flex-col"
        data-chat-body
        data-details-open={detailsOpen || undefined}
        ref={setChatBodyEl}
      >
        {detailsOpen && (detailsCard ?? (
          <ChatDetailsCard
            workspaceId={workspaceId}
            chatId={chatId}
            isStreaming={isStreaming}
            messages={displayedMessages}
            workspacePath={isProjectless ? null : localWorkspaceRoot}
            workspaceSsh={workspaceSsh ?? null}
            onReviewChanges={paneId ? reviewProjectChanges : undefined}
            onOpenTasks={paneId ? openProjectTasks : undefined}
            onOpenTask={paneId ? openProjectTask : undefined}
            onOpenArtifact={paneId ? openChatArtifact : undefined}
            onOpenUrl={openSourceUrl}
            onHandOff={canHandOff ? openHandoff : undefined}
          />
        ))}
        <MessageTimelineRail
          messages={displayedMessages}
          virtualizer={virtualizer}
          rangeStart={virtualizer.range?.startIndex ?? null}
          rangeEnd={virtualizer.range?.endIndex ?? null}
        />
        <MessageScroller>
          <MessageScrollerViewport
            id={messageScrollerViewportId}
            className="px-6 pb-[calc(var(--composer-dock-height,0px)+1rem)] pt-6 [--scroll-fade-b-size:0px]"
          >
            <MessageScrollerContent
              aria-busy={isStreaming}
              className="relative block min-h-full"
            >
              {displayedMessages.length === 0 ? (showEmptyState ? (emptyState ?? (
                <div>
                  {mrHandoff.context && !mrHandoff.context.started && userMessageCount === 0 && chat ? (
                    <MrChatStarter
                      chatId={chatId}
                      workspaceId={workspaceId}
                      runtimeUrl={runtimeUrl}
                      paneId={paneId}
                      composerPreferences={chat.composer_preferences}
                    />
                  ) : (
                    <EmptyState
                      mrContext={mrHandoff.context}
                      mrActionsDisabled={!mrHandoff.enabled}
                      onSubmit={handleEmptySubmit}
                      onMrAction={(action) => {
                        const lease = mrHandoff.capture();
                        if (!lease || !chat) return;
                        void runMrChatAction(
                          lease,
                          action,
                          chat.composer_preferences,
                          { paneId, continuing: false },
                        );
                      }}
                    />
                  )}
                </div>
              )) : null) : (
                <div
                  ref={virtualizer.containerRef}
                  data-transcript-rows=""
                  className="relative w-full"
                >
                  {virtualizer.getVirtualItems().map((virtualItem) => {
                    const message = displayedMessages[virtualItem.index];
                    const index = virtualItem.index;
                    if (!message) return null;

                    return (
                      <div
                        key={virtualItem.key}
                        ref={virtualizer.measureElement}
                        data-index={virtualItem.index}
                        className="absolute inset-s-0 top-0 w-full"
                      >
                        <div className="mx-auto w-full max-w-chat px-2 pb-1 sm:px-2">
                          {!managementOnly && timeDividers.has(message.id) && (
                            <TimeDividerLine divider={timeDividers.get(message.id)!} />
                          )}
                          {dateMarkers.has(message.id) && (
                            <Marker className="justify-center py-4" data-conversation-date>
                              <MarkerContent className="px-3 py-1 text-xs font-medium">
                                <time dateTime={dateMarkers.get(message.id)}>
                                  {conversationDateLabel(dateMarkers.get(message.id)!, i18n.language, dateNow)}
                                </time>
                              </MarkerContent>
                            </Marker>
                          )}
                          {message.role === 'system' ? (
                            <Marker variant="separator" className="px-2 py-4">
                              <MarkerContent className="flex items-center gap-1.5">
                                <span className="text-xs uppercase tracking-widest text-muted-foreground/60 select-none">
                                  {getCompactionLabel(message, t)}
                                </span>
                                {getCompactionSummary(message) ? (
                                  <HoverCard openDelay={150} closeDelay={80}>
                                    <HoverCardTrigger
                                      render={
                                        <button
                                          type="button"
                                          aria-label={t('show_compacted_summary')}
                                          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground/60 outline-hidden transition-colors hover:bg-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
                                        />
                                      }
                                    >
                                      <InfoIcon className="h-3 w-3" aria-hidden="true" />
                                    </HoverCardTrigger>
                                    <HoverCardContent
                                      side="top"
                                      align="center"
                                      className="w-80 max-w-[min(20rem,calc(100vw-2rem))] space-y-2 p-3 text-xs"
                                    >
                                      <div className="font-medium text-popover-foreground">
                                        {t('compacted_summary')}
                                      </div>
                                      <div className="max-h-64 overflow-auto whitespace-pre-wrap text-muted-foreground">
                                        {getCompactionSummary(message)}
                                      </div>
                                    </HoverCardContent>
                                  </HoverCard>
                                ) : null}
                              </MarkerContent>
                            </Marker>
                          ) : message.role === 'assistant' ? (
                            // Keep the same assistant component through completion.
                            // Only the live row subscribes to streamed content.
                            <StreamingMessageBubble
                              workspaceId={workspaceId}
                              chatId={chatId}
                              fallback={message}
                              isStreaming={message.id === streamingMessageId}
                              workDurationMs={assistantWorkDurations.get(message.id)}
                              collapseWorkOnMount={message.id === justCompletedAssistantMessageId}
                              onWorkCollapseComplete={handleWorkCollapseComplete}
                              showAssignments={managementOnly}
                              managementOnly={managementOnly}
                              isLastMessage={index === displayedMessages.length - 1}
                              onRetry={handleRetry}
                              onResume={handleResume}
                              onEdit={handleEdit}
                              onFork={managementOnly ? undefined : handleFork}
                              onCopy={handleCopy}
                              variants={message.messageId ? variantsByMessageId[message.messageId] : undefined}
                              onLoadVariants={handleLoadVariants}
                              onSwitchVariant={handleSwitchVariant}
                              llms={llms}
                              runtimeUrl={runtimeUrl ?? undefined}
                              paneId={paneId}
                              onOpenMcpApp={handleOpenMcpApp}
                            />
                          ) : (
                            <MessageBubble
                              workspaceId={workspaceId}
                              message={message}
                              wakeupUpdates={wakeupUpdates.get(message.id)}
                              isStreaming={false}
                              showAssignments={managementOnly}
                              managementOnly={managementOnly}
                              workDurationMs={assistantWorkDurations.get(message.id)}
                              collapseWorkOnMount={message.id === justCompletedAssistantMessageId}
                              onWorkCollapseComplete={handleWorkCollapseComplete}
                              isLastMessage={index === displayedMessages.length - 1}
                              onRetry={handleRetry}
                              onResume={handleResume}
                              onEdit={handleEdit}
                              onFork={managementOnly ? undefined : handleFork}
                              onCopy={handleCopy}
                              variants={message.messageId ? variantsByMessageId[message.messageId] : undefined}
                              onLoadVariants={handleLoadVariants}
                              onSwitchVariant={handleSwitchVariant}
                              llms={llms}
                              chatId={chatId}
                              paneId={paneId}
                              onOpenMcpApp={handleOpenMcpApp}
                              runtimeUrl={runtimeUrl ?? undefined}
                            />
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              {/* Room below the rows for an anchored turn; sized directly by
                  useTranscriptScroll so streaming never re-renders the shell. */}
              <div ref={transcript.spacerRef} aria-hidden hidden data-transcript-spacer />
            </MessageScrollerContent>
          </MessageScrollerViewport>
          {displayedMessages.length > 0 && (
            <MessageScrollerButton
              direction="end"
              behavior="smooth"
              onClick={handleJumpToLatest}
              aria-label={isStreaming ? t('scroll_to_bottom_streaming') : t('scroll_to_bottom')}
              variant="outline"
              size="icon"
              data-streaming={isStreaming || undefined}
              className={cn(GLASS_CHIP_CLASS, 'z-20 rounded-full shadow-lg data-[direction=end]:bottom-[calc(var(--composer-dock-height,0px)+0.75rem)]')}
            >
              <ArrowDownIcon size="1em" />
              {/* The reply is still arriving below where the reader stopped. */}
              {isStreaming && (
                <span
                  aria-hidden
                  data-jump-live
                  className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full border-2 border-card bg-primary motion-safe:animate-pulse"
                />
              )}
              <span className="sr-only">
                {isStreaming ? t('scroll_to_bottom_streaming') : t('scroll_to_bottom')}
              </span>
            </MessageScrollerButton>
          )}
        </MessageScroller>
      </div>{/* /timeline-rail wrapper */}

      {/* The transcript above keeps an 8px scrollbar gutter on its right
          (`scrollbar-gutter: stable`, globals.css's scrollbar width), so this
          row adds it to its right padding to end where the messages do. */}
      <div ref={composerDockRef} className="relative z-30 shrink-0 pl-6 pr-8 pb-4 sm:pb-5" data-composer-dock>
        {/* Mirrors ChatInputComposer's own outer wrapper (mx-auto w-full
            max-w-chat px-2) so the follow-up chips line up with the composer's
            left edge instead of hugging the far side of this padding box. */}
        {chat ? (
          <div className="mx-auto w-full max-w-chat px-2">
            <MrChatSummaryFollowups
              chatId={chatId}
              workspaceId={workspaceId}
              runtimeUrl={runtimeUrl}
              paneId={paneId}
              composerPreferences={chat.composer_preferences}
              userMessageCount={userMessageCount}
              disabled={isStreaming}
            />
          </div>
        ) : null}
        <ChatInputComposer
          resting={composerResting}
          restOnScroll={composerScrollRest.rested}
          onWake={composerScrollRest.wake}
          onSubmit={handleSubmit}
          onCompact={handleCompact}
          isCompacting={isCompacting}
          onStop={handleStop}
          onResume={resumableMessageId ? resumeLatestTurn : undefined}
          isBusy={isStreaming}
          queuedPrompts={queuedPrompts}
          queueHeld={queueHeld}
          steeringPrompts={steeringPrompts}
          onSteerQueuedPrompt={handleSteerQueuedPrompt}
          onRemoveQueuedPrompt={handleRemoveQueuedPrompt}
          onResumePromptQueue={handleResumePromptQueue}
          chat={composerChat}
          llms={llms}
          canUseLlms={canUseLlms}
          canRefreshLlms={canRefreshLlms}
          onRefreshLlms={refreshLlms}
          isRefreshingLlms={isRefreshingLlms}
          runtimeUrlOverride={runtimeUrl}
          localPathAttachmentsEnabled={!isRemoteWorkspace && !managementOnly}
          onPreferencesChange={handlePreferencesChange}
          inputPlaceholder={
            managementOnly ? t('composer_manager_prompt')
              : planPillActive ? t('composer_ask_plan_modifications') : undefined
          }
          // A plan awaiting review is the next step; a suggestion would compete with it.
          suggestion={planPillActive ? null : promptSuggestion}
          historyMessages={userMessageHistory}
          paneId={paneId}
          topAccessory={composerTopAccessory}
          inputAccessory={composerInputAccessory}
          runContext={composerRunContext}
          showExpandButton={false}
          initialFiles={initialFiles}
          initialFilesKey={initialFilesKey}
          initialSubmission={initialSubmission}
          onInitialFilesAttached={onInitialFilesAttached}
        />
        <ApprovalSheet
          workspaceId={workspaceId}
          runtimeUrl={runtimeUrl}
          chatId={chatId}
          pending={pendingApproval}
          dock={questionDock}
        />
      </div>
    </div>
  );

  return (
    <ChatSessionProvider
      paneId={linkPaneId}
      chatId={chatId}
      workspaceId={workspaceId}
      workspaceRoot={chatWorkspaceRoot}
    >
      {body}
    </ChatSessionProvider>
  );
}

function EmptyState({
  mrContext,
  mrActionsDisabled,
  onSubmit,
  onMrAction,
}: {
  mrContext: MrChatContext | null;
  mrActionsDisabled: boolean;
  onSubmit: (p: string) => void;
  onMrAction: (action: MrChatAction) => void;
}) {
  const { t } = useTranslation('chat');
  // A chat rooted on a merge request opens onto this screen too, where
  // "Explain this codebase" / "Refactor a module" are noise — the user is here
  // to work on one specific MR. Offer that MR's actions instead, and run them
  // through the same dispatcher the rail uses so they arrive as real actions
  // rather than free text the agent has to interpret.
  const mrActions = mrContext ? mrEmptyStateActions(Boolean(mrContext.checkoutPath)) : [];

  if (mrContext && mrActions.length > 0) {
    return (
      <div className="mx-auto flex w-full max-w-chat flex-col items-center justify-center py-24 text-center gap-3">
        <h2 className="text-xl font-bold">
          {t('mr_empty_state_title', { iid: mrContext.iid })}
        </h2>
        <p className="text-muted-foreground max-w-md truncate">{mrContext.title}</p>
        <div className="mt-4 flex flex-wrap justify-center gap-2 max-w-xl">
          {mrActions.map((action) => (
            <button
              key={action.id}
              disabled={mrActionsDisabled}
              title={action.description}
              className="rounded-full border border-border bg-background px-4 py-1.5 text-sm text-muted-foreground hover:bg-hover hover:text-foreground transition-colors"
              onClick={() => onMrAction(action.id)}
            >
              {action.label}
            </button>
          ))}
        </div>
      </div>
    );
  }

  const prompts = [
    { label: t('empty_prompt_explain'), prompt: 'Explain this codebase' },
    { label: t('empty_prompt_fix_bugs'), prompt: 'Find and fix bugs' },
    { label: t('empty_prompt_write_tests'), prompt: 'Write tests' },
    { label: t('empty_prompt_refactor'), prompt: 'Refactor a module' },
  ];
  return (
    <div className="mx-auto flex w-full max-w-chat flex-col items-center justify-center py-24 text-center gap-3">
      <h2 className="text-xl font-bold">{t('empty_state_title')}</h2>
      <p className="text-muted-foreground max-w-md">
        {t('empty_state_desc')}
      </p>
      <div className="mt-4 flex flex-wrap justify-center gap-2 max-w-lg">
        {prompts.map((item) => (
          <button
            key={item.prompt}
            className="rounded-full border border-border bg-background px-4 py-1.5 text-sm text-muted-foreground hover:bg-hover hover:text-foreground transition-colors"
            onClick={() => onSubmit(item.prompt)}
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}
