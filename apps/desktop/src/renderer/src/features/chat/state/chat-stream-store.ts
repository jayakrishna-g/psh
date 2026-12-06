import { create } from 'zustand';
import {
  EMPTY_STREAM_STATE,
  type BackgroundTask,
  type ChatErrorInfo,
  type ChatStatus,
  type ChatStreamState,
  type ChatUsage,
  type ForegroundExec,
  type LlmRetryStatus,
  type PendingInteraction,
} from 'cairnly-runtime-bindings/stream-manager';
import type { InterruptedTask, QueuedPrompt, SteeringPrompt, TaskMonitor, Todo } from 'cairnly-runtime-bindings/types';
import type { ContentPart, StructuredMessage, SubAgentTask } from 'cairnly-runtime-bindings/structured';
import { planReviewStateFromMessages } from '@/features/chat/plan-review-state';

export const EMPTY_STEERING_PROMPTS: readonly SteeringPrompt[] = [];
const EMPTY_MONITORS: readonly TaskMonitor[] = [];
const EMPTY_INTERRUPTED: readonly InterruptedTask[] = [];

/**
 * Snapshot of the currently-streaming assistant message's *content*,
 * decoupled from the `messages` array so that text/tool/reasoning deltas
 * arriving per-RAF only re-render the trailing bubble — not the whole
 * transcript or anything that subscribes to the messages array.
 *
 * `id` is the message's stable id (matches `streamingMessageId`); a separate
 * `messageId` field tracks the pendingId → realId swap that occurs when the
 * server commits the message (see `StructuredMessageBuilder.handleCommittedMessage`).
 */
export type StreamingContentSnapshot = {
  id: string;
  messageId: string | null;
  content: string;
  contentParts: ContentPart[];
  isEmpty: boolean;
  llmRetryStatus: LlmRetryStatus | null;
  /** Latest live runtime progress for the empty in-flight assistant bubble. */
  runtimeStatusMessage: string | null;
  activeAutoReviews: Record<string, string>;
};

export type HydrationState =
  | { state: 'idle' }
  | { state: 'pending'; startedAt: number }
  | { state: 'ready'; durationMs?: number }
  | { state: 'error'; error: string };

/** Runtime chat ids are only unique inside their workspace/runtime scope. */
export function chatStreamKey(workspaceId: string, chatId: string): string {
  return `${workspaceId}\u001f${chatId}`;
}

type ChatStreamStoreState = {
  chatsById: Record<string, ChatStreamState['chat']>;
  messageArraysByChatId: Record<string, readonly StructuredMessage[]>;
  planReviewStateByChatId: Record<string, boolean | null>;
  statusByChatId: Record<string, ChatStatus>;
  streamingMessageIdByChatId: Record<string, string | null>;
  llmRetryStatusByChatId: Record<string, LlmRetryStatus | null>;
  errorByChatId: Record<string, string | null>;
  /** Structured form of the error above, when the runtime classified it. */
  errorInfoByChatId: Record<string, ChatErrorInfo | null>;
  workingByChatId: Record<string, boolean>;
  /**
   * Wall-clock ms when the current turn began streaming, keyed by chatId.
   * Stamped on the not-working → working edge and cleared when the turn ends.
   * Survives ChatShell remounts (chat switches) so the "Working…" elapsed
   * timer resumes instead of restarting from 0. Lost on full reload — the
   * timer then falls back to the user message's createdAt.
   */
  turnStartedAtByChatId: Record<string, number>;
  pendingDeferredByChatId: Record<string, PendingInteraction | null>;
  usageByChatId: Record<string, ChatUsage | null>;
  activeStreamIdByChatId: Record<string, string | null>;
  todosByChatId: Record<string, readonly Todo[]>;
  subAgentTasksByChatId: Record<string, Record<string, SubAgentTask>>;
  backgroundTasksByChatId: Record<string, readonly BackgroundTask[]>;
  taskMonitorsByChatId: Record<string, readonly TaskMonitor[]>;
  /** Work an earlier Runtime process was running when it stopped. */
  interruptedTasksByChatId: Record<string, readonly InterruptedTask[]>;
  /** Foreground `execute` commands streaming live output (turn-ephemeral). */
  foregroundExecsByChatId: Record<string, readonly ForegroundExec[]>;
  queuedPromptsByChatId: Record<string, readonly QueuedPrompt[]>;
  /** The user stopped the chat: its queue waits for Resume. */
  queueHeldByChatId: Record<string, boolean>;
  steeringPromptsByChatId: Record<string, readonly SteeringPrompt[]>;
  activeStreamingChatIds: ReadonlySet<string>;
  hydrationByChatId: Record<string, HydrationState>;
  /** Cursor for a chat's earlier turns not loaded yet; null once all are. */
  historyBeforeByChatId: Record<string, string | null>;

  hydrateFromStreamState: (workspaceId: string, chatId: string, state: ChatStreamState) => void;
  markHydrationPending: (workspaceId: string, chatId: string) => void;
  markHydrationReady: (workspaceId: string, chatId: string, durationMs?: number) => void;
  markHydrationError: (workspaceId: string, chatId: string, error: Error) => void;
  clearChat: (workspaceId: string, chatId: string) => void;
  clearAll: () => void;
  resetForTests: () => void;
};

export const EMPTY_MESSAGES: readonly StructuredMessage[] = Object.freeze([]);
export const EMPTY_TODOS: readonly Todo[] = Object.freeze([]);
const EMPTY_TASKS = Object.freeze({}) as Record<string, SubAgentTask>;
const EMPTY_BG_TASKS = Object.freeze([]) as readonly BackgroundTask[];
const EMPTY_FOREGROUND_EXECS = Object.freeze([]) as readonly ForegroundExec[];
export const EMPTY_QUEUED_PROMPTS = Object.freeze([]) as readonly QueuedPrompt[];

type KeyedListener = () => void;

// Pure text/reasoning/tool deltas are the renderer's highest-frequency state
// updates. Keep their full state and content snapshots outside the global
// Zustand object so one active bubble does not wake every chat/sidebar/store
// selector in the application. React consumers subscribe to only their chat
// key through the keyed listener maps below.
const latestStreamStates = new Map<string, ChatStreamState>();
// Render identity is local UI state. A durable commit may replace the pending
// message ID, but the visible row and its measured size must remain the same.
const transcriptRowKeys = new Map<string, Map<string, string>>();
const streamingContentSnapshots = new Map<string, StreamingContentSnapshot>();
const streamStateListeners = new Map<string, Set<KeyedListener>>();
const streamingContentListeners = new Map<string, Set<KeyedListener>>();

export function getTranscriptRowKey(workspaceId: string, chatId: string, messageId: string): string {
  return transcriptRowKeys.get(chatStreamKey(workspaceId, chatId))?.get(messageId) ?? messageId;
}

function retainCommittedRowKey(key: string, state: ChatStreamState): void {
  const previous = latestStreamStates.get(key);
  let aliases = transcriptRowKeys.get(key);
  if (aliases && (previous?.streamingMessageId !== state.streamingMessageId || previous?.messages.length !== state.messages.length || !state.streamingMessageId)) {
    const ids = new Set(state.messages.map((message) => message.id));
    for (const id of aliases.keys()) if (!ids.has(id)) aliases.delete(id);
    if (aliases.size === 0) transcriptRowKeys.delete(key);
  }
  const previousId = previous?.streamingMessageId;
  // Ordinary text and command-output frames keep the ID; no transcript scan.
  if (!previous || !previousId || previousId === state.streamingMessageId) return;
  if (state.messages.some((message) => message.id === previousId)) return;
  if (previous.activeStreamId && state.activeStreamId && previous.activeStreamId !== state.activeStreamId) return;
  const index = previous.messages.findIndex((message) => message.id === previousId);
  const pending = previous.messages[index];
  // Status markers can be inserted in the same coalesced snapshot as commit.
  // Find the active reply by identity rather than its previous list position.
  let committedIndex = state.streamingMessageId
    ? state.messages.findIndex((message) => message.id === state.streamingMessageId)
    : state.messages.length - 1;
  while (!state.streamingMessageId && committedIndex >= 0 && state.messages[committedIndex].role !== 'assistant') committedIndex -= 1;
  const committed = state.messages[committedIndex];
  if (pending?.role !== 'assistant' || pending.messageId || committed?.role !== 'assistant' || committed.messageId !== committed.id) return;
  if (state.streamingMessageId !== committed.id && state.status !== 'done' && state.status !== 'error') return;
  const userBefore = previous.messages.slice(0, index).reverse().find((message) => message.role === 'user');
  const userAfter = state.messages.slice(0, committedIndex).reverse().find((message) => message.role === 'user');
  if ((userBefore?.messageId ?? userBefore?.id) !== (userAfter?.messageId ?? userAfter?.id)) return;
  aliases ??= new Map();
  aliases.set(committed.id, previousId);
  transcriptRowKeys.set(key, aliases);
}

function subscribeKeyed(
  listenersByKey: Map<string, Set<KeyedListener>>,
  key: string,
  listener: KeyedListener,
): () => void {
  const listeners = listenersByKey.get(key) ?? new Set<KeyedListener>();
  listeners.add(listener);
  listenersByKey.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByKey.delete(key);
  };
}

function notifyKeyed(
  listenersByKey: Map<string, Set<KeyedListener>>,
  key: string,
): void {
  for (const listener of listenersByKey.get(key) ?? []) listener();
}

function publishLatestStreamState(key: string, state: ChatStreamState): void {
  if (latestStreamStates.get(key) === state) return;
  latestStreamStates.set(key, state);
  notifyKeyed(streamStateListeners, key);
}

function publishStreamingContent(
  key: string,
  snapshot: StreamingContentSnapshot | null,
): void {
  const current = streamingContentSnapshots.get(key) ?? null;
  if (streamingSnapshotsEqual(current, snapshot)) return;
  if (snapshot) streamingContentSnapshots.set(key, snapshot);
  else streamingContentSnapshots.delete(key);
  notifyKeyed(streamingContentListeners, key);
}

function clearKeyedChatState(key: string): void {
  transcriptRowKeys.delete(key);
  const hadStreamState = latestStreamStates.delete(key);
  const hadStreamingContent = streamingContentSnapshots.delete(key);
  if (hadStreamState) notifyKeyed(streamStateListeners, key);
  if (hadStreamingContent) notifyKeyed(streamingContentListeners, key);
}

function clearAllKeyedChatState(): void {
  const streamKeys = [...latestStreamStates.keys()];
  const contentKeys = [...streamingContentSnapshots.keys()];
  latestStreamStates.clear();
  transcriptRowKeys.clear();
  streamingContentSnapshots.clear();
  for (const key of streamKeys) notifyKeyed(streamStateListeners, key);
  for (const key of contentKeys) notifyKeyed(streamingContentListeners, key);
}

export function subscribeChatStreamState(
  workspaceId: string,
  chatId: string,
  listener: KeyedListener,
): () => void {
  return subscribeKeyed(streamStateListeners, chatStreamKey(workspaceId, chatId), listener);
}

export function subscribeStreamingContent(
  workspaceId: string,
  chatId: string,
  listener: KeyedListener,
): () => void {
  return subscribeKeyed(streamingContentListeners, chatStreamKey(workspaceId, chatId), listener);
}

export function getStreamingContentSnapshot(
  workspaceId: string | null,
  chatId: string | null,
): StreamingContentSnapshot | null {
  if (!workspaceId || !chatId) return null;
  return streamingContentSnapshots.get(chatStreamKey(workspaceId, chatId)) ?? null;
}

/**
 * Stable-shape predicate for the messages array.
 *
 * Preserve `prev` only when every row whose object identity changed is the
 * row at the position of `streamingId`. Any other identity change (length,
 * id sequence, same-id-but-different-object on non-streaming state like a
 * plan record being re-saved) forces a new array reference so React sees the
 * update.
 *
 * This is the heart of Piece C: per-token deltas to the in-flight assistant
 * row preserve the array reference, so the virtualizer's count stays
 * referentially stable and the surrounding `useMemo`s in chat-shell stop
 * re-running. The streaming bubble reads its content from the keyed
 * streaming-content cache instead.
 */
function stableArray(
  prev: readonly StructuredMessage[] | undefined,
  next: readonly StructuredMessage[],
  streamingId: string | null,
): readonly StructuredMessage[] {
  if (!prev || prev.length !== next.length) return next;
  for (let i = 0; i < next.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (a === b) continue;
    if (a.id !== b.id) return next; // shape change (insert/remove with same length is impossible if ids differ)
    if (b.id !== streamingId) return next; // same-id non-streaming update (plan state, etc.)
  }
  return prev;
}

function streamingSnapshotOf(
  state: ChatStreamState,
): StreamingContentSnapshot | null {
  const streamingId = state.streamingMessageId;
  if (!streamingId) return null;
  const msg = state.messages.find((m) => m.id === streamingId);
  if (!msg) return null;
  const content = msg.content ?? '';
  const contentParts = msg.contentParts ?? [];
  return {
    id: msg.id,
    messageId: msg.messageId ?? null,
    content,
    contentParts,
    isEmpty: content.trim().length === 0 && contentParts.length === 0,
    llmRetryStatus: state.llmRetryStatus,
    runtimeStatusMessage: state.runtimeStatusMessage,
    activeAutoReviews: state.activeAutoReviews,
  };
}

function streamingSnapshotsEqual(
  a: StreamingContentSnapshot | null,
  b: StreamingContentSnapshot | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.messageId === b.messageId &&
    a.content === b.content &&
    a.contentParts === b.contentParts &&
    a.isEmpty === b.isEmpty &&
    a.llmRetryStatus === b.llmRetryStatus &&
    a.activeAutoReviews === b.activeAutoReviews &&
    a.runtimeStatusMessage === b.runtimeStatusMessage
  );
}

function isEffectivelyEmpty(state: ChatStreamState): boolean {
  return (
    state.status === 'idle'
    && state.messages.length === 0
    && state.chat == null
    && state.streamingMessageId == null
    && state.error == null
    && state.pendingDeferred == null
    && state.lastUsage == null
    && state.activeStreamId == null
    && (state.todos?.length ?? 0) === 0
    && Object.keys(state.subAgentTasks ?? {}).length === 0
    && (state.taskMonitors?.length ?? 0) === 0
    && (state.interruptedTasks?.length ?? 0) === 0
    && (state.backgroundTasks?.length ?? 0) === 0
    && (state.steeringPrompts?.length ?? 0) === 0
    && (state.queuedPrompts?.length ?? 0) === 0
  );
}

/** A turn is in progress: submitted, streaming, or paused on the user. */
export function isStreamStateWorking(state: ChatStreamState): boolean {
  const terminal = state.status === 'done' || state.status === 'error';
  return (
    state.status === 'submitted'
    || state.status === 'streaming'
    || (Boolean(state.activeStreamId) && !terminal)
    || Boolean(state.pendingDeferred)
  );
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/** Assign-if-changed: returns `current` if `current[key] === value`, else a new object. */
function setIfChanged<T>(
  current: Record<string, T>,
  key: string,
  value: T,
): Record<string, T> {
  if (current[key] === value) return current;
  return { ...current, [key]: value };
}

function initialState(): Omit<
  ChatStreamStoreState,
  | 'hydrateFromStreamState'
  | 'markHydrationPending'
  | 'markHydrationReady'
  | 'markHydrationError'
  | 'clearChat'
  | 'clearAll'
  | 'resetForTests'
> {
  return {
    chatsById: {},
    messageArraysByChatId: {},
    planReviewStateByChatId: {},
    statusByChatId: {},
    streamingMessageIdByChatId: {},
    llmRetryStatusByChatId: {},
    errorByChatId: {},
    errorInfoByChatId: {},
    workingByChatId: {},
    turnStartedAtByChatId: {},
    pendingDeferredByChatId: {},
    usageByChatId: {},
    activeStreamIdByChatId: {},
    todosByChatId: {},
    subAgentTasksByChatId: {},
    backgroundTasksByChatId: {},
    taskMonitorsByChatId: {},
    interruptedTasksByChatId: {},
    foregroundExecsByChatId: {},
    queuedPromptsByChatId: {},
    queueHeldByChatId: {},
    steeringPromptsByChatId: {},
    activeStreamingChatIds: new Set<string>(),
    hydrationByChatId: {},
    historyBeforeByChatId: {},
  };
}

export const useChatStreamStore = create<ChatStreamStoreState>((set) => ({
  ...initialState(),

  hydrateFromStreamState: (workspaceId, chatId, state) => {
    const key = chatStreamKey(workspaceId, chatId);
    if (isEffectivelyEmpty(state)) {
      useChatStreamStore.getState().clearChat(workspaceId, chatId);
      return;
    }

    // Publish the row identity before Zustand notifies the transcript, including
    // when coalescing delivers committed_message and done in one snapshot.
    retainCommittedRowKey(key, state);

    set((current) => {
      const todos = state.todos ?? EMPTY_TODOS;
      const working = isStreamStateWorking(state);

      // Stable-shape array discipline: per-token deltas to the streaming row
      // preserve the array reference. See `stableArray` for the predicate.
      const prevArray = current.messageArraysByChatId[key];
      const nextArray = stableArray(prevArray, state.messages, state.streamingMessageId);
      const planReviewStateByChatId = nextArray === prevArray
        ? current.planReviewStateByChatId
        : setIfChanged(
            current.planReviewStateByChatId,
            key,
            planReviewStateFromMessages(nextArray),
          );

      // Identity-stable `activeStreamingChatIds`: only replace the Set when
      // membership actually changes, so per-row sidebar indicators don't
      // re-render on every flush.
      const wasWorking = current.activeStreamingChatIds.has(key);
      let activeStreamingChatIds = current.activeStreamingChatIds;
      if (wasWorking !== working) {
        const nextIds = new Set(current.activeStreamingChatIds);
        if (working) nextIds.add(key);
        else nextIds.delete(key);
        activeStreamingChatIds = nextIds;
      }

      // Durable turn-start timestamp for the "Working…" elapsed timer. Stamp
      // on the not-working → working edge; clear when the turn ends. After a
      // reload this re-stamps to "now" (wrong) — WorkingStatus prefers the
      // user message createdAt in that case, so the stale stamp is harmless.
      let turnStartedAtByChatId = current.turnStartedAtByChatId;
      if (working && !wasWorking) {
        turnStartedAtByChatId = { ...current.turnStartedAtByChatId, [key]: Date.now() };
      } else if (!working && wasWorking && key in current.turnStartedAtByChatId) {
        turnStartedAtByChatId = withoutKey(current.turnStartedAtByChatId, key);
      }

      const hydrationByChatId = state.chat
        ? (
            current.hydrationByChatId[key]?.state === 'pending'
              ? { ...current.hydrationByChatId, [key]: { state: 'ready' as const } }
              : current.hydrationByChatId[key]
                ? current.hydrationByChatId
                : { ...current.hydrationByChatId, [key]: { state: 'ready' as const } }
          )
        : current.hydrationByChatId;

      const next = {
        chatsById: setIfChanged(current.chatsById, key, state.chat),
        messageArraysByChatId: nextArray === prevArray
          ? current.messageArraysByChatId
          : { ...current.messageArraysByChatId, [key]: nextArray },
        planReviewStateByChatId,
        statusByChatId: setIfChanged(current.statusByChatId, key, state.status),
        streamingMessageIdByChatId: setIfChanged(
          current.streamingMessageIdByChatId,
          key,
          state.streamingMessageId,
        ),
        llmRetryStatusByChatId: setIfChanged(
          current.llmRetryStatusByChatId,
          key,
          state.llmRetryStatus,
        ),
        errorByChatId: setIfChanged(current.errorByChatId, key, state.error),
        errorInfoByChatId: setIfChanged(current.errorInfoByChatId, key, state.errorInfo),
        workingByChatId: setIfChanged(current.workingByChatId, key, working),
        turnStartedAtByChatId,
        pendingDeferredByChatId: setIfChanged(
          current.pendingDeferredByChatId,
          key,
          state.pendingDeferred,
        ),
        usageByChatId: setIfChanged(current.usageByChatId, key, state.lastUsage),
        activeStreamIdByChatId: setIfChanged(
          current.activeStreamIdByChatId,
          key,
          state.activeStreamId,
        ),
        todosByChatId: setIfChanged(current.todosByChatId, key, todos),
        subAgentTasksByChatId: setIfChanged(
          current.subAgentTasksByChatId,
          key,
          state.subAgentTasks ?? EMPTY_TASKS,
        ),
        backgroundTasksByChatId: setIfChanged(
          current.backgroundTasksByChatId,
          key,
          state.backgroundTasks ?? EMPTY_BG_TASKS,
        ),
        taskMonitorsByChatId: setIfChanged(current.taskMonitorsByChatId, key, state.taskMonitors ?? EMPTY_MONITORS),
        interruptedTasksByChatId: setIfChanged(current.interruptedTasksByChatId, key, state.interruptedTasks ?? EMPTY_INTERRUPTED),
        foregroundExecsByChatId: setIfChanged(
          current.foregroundExecsByChatId,
          key,
          state.foregroundExecs ?? EMPTY_FOREGROUND_EXECS,
        ),
        steeringPromptsByChatId: setIfChanged(current.steeringPromptsByChatId, key, state.steeringPrompts ?? EMPTY_STEERING_PROMPTS),
        queuedPromptsByChatId: setIfChanged(
          current.queuedPromptsByChatId,
          key,
          state.queuedPrompts ?? EMPTY_QUEUED_PROMPTS,
        ),
        queueHeldByChatId: setIfChanged(current.queueHeldByChatId, key, state.queueHeld === true),
        activeStreamingChatIds,
        hydrationByChatId,
        historyBeforeByChatId: setIfChanged(current.historyBeforeByChatId, key, state.historyBefore ?? null),
      };

      const unchanged = (
        next.chatsById === current.chatsById
        && next.messageArraysByChatId === current.messageArraysByChatId
        && next.planReviewStateByChatId === current.planReviewStateByChatId
        && next.statusByChatId === current.statusByChatId
        && next.streamingMessageIdByChatId === current.streamingMessageIdByChatId
        && next.llmRetryStatusByChatId === current.llmRetryStatusByChatId
        && next.errorByChatId === current.errorByChatId
        && next.errorInfoByChatId === current.errorInfoByChatId
        && next.workingByChatId === current.workingByChatId
        && next.turnStartedAtByChatId === current.turnStartedAtByChatId
        && next.pendingDeferredByChatId === current.pendingDeferredByChatId
        && next.usageByChatId === current.usageByChatId
        && next.activeStreamIdByChatId === current.activeStreamIdByChatId
        && next.todosByChatId === current.todosByChatId
        && next.subAgentTasksByChatId === current.subAgentTasksByChatId
        && next.taskMonitorsByChatId === current.taskMonitorsByChatId
        && next.interruptedTasksByChatId === current.interruptedTasksByChatId
        && next.backgroundTasksByChatId === current.backgroundTasksByChatId
        && next.foregroundExecsByChatId === current.foregroundExecsByChatId
        && next.steeringPromptsByChatId === current.steeringPromptsByChatId
        && next.queuedPromptsByChatId === current.queuedPromptsByChatId
        && next.queueHeldByChatId === current.queueHeldByChatId
        && next.activeStreamingChatIds === current.activeStreamingChatIds
        && next.hydrationByChatId === current.hydrationByChatId
        && next.historyBeforeByChatId === current.historyBeforeByChatId
      );
      return unchanged ? current : next;
    });
    publishLatestStreamState(key, state);
    publishStreamingContent(key, streamingSnapshotOf(state));
  },

  markHydrationPending: (workspaceId, chatId) => set((current) => ({
    hydrationByChatId: {
      ...current.hydrationByChatId,
      [chatStreamKey(workspaceId, chatId)]: { state: 'pending', startedAt: performance.now() },
    },
  })),

  markHydrationReady: (workspaceId, chatId, durationMs) => set((current) => ({
    hydrationByChatId: {
      ...current.hydrationByChatId,
      [chatStreamKey(workspaceId, chatId)]: { state: 'ready', durationMs },
    },
  })),

  markHydrationError: (workspaceId, chatId, error) => set((current) => ({
    hydrationByChatId: {
      ...current.hydrationByChatId,
      [chatStreamKey(workspaceId, chatId)]: { state: 'error', error: error.message },
    },
  })),

  clearChat: (workspaceId, chatId) => {
    const key = chatStreamKey(workspaceId, chatId);
    clearKeyedChatState(key);
    set((current) => {
      let activeStreamingChatIds = current.activeStreamingChatIds;
      if (activeStreamingChatIds.has(key)) {
        const next = new Set(activeStreamingChatIds);
        next.delete(key);
        activeStreamingChatIds = next;
      }
      return {
        chatsById: withoutKey(current.chatsById, key),
        messageArraysByChatId: withoutKey(current.messageArraysByChatId, key),
        planReviewStateByChatId: withoutKey(current.planReviewStateByChatId, key),
        statusByChatId: withoutKey(current.statusByChatId, key),
        streamingMessageIdByChatId: withoutKey(current.streamingMessageIdByChatId, key),
        llmRetryStatusByChatId: withoutKey(current.llmRetryStatusByChatId, key),
        errorByChatId: withoutKey(current.errorByChatId, key),
        errorInfoByChatId: withoutKey(current.errorInfoByChatId, key),
        workingByChatId: withoutKey(current.workingByChatId, key),
        turnStartedAtByChatId: withoutKey(current.turnStartedAtByChatId, key),
        pendingDeferredByChatId: withoutKey(current.pendingDeferredByChatId, key),
        usageByChatId: withoutKey(current.usageByChatId, key),
        activeStreamIdByChatId: withoutKey(current.activeStreamIdByChatId, key),
        todosByChatId: withoutKey(current.todosByChatId, key),
        subAgentTasksByChatId: withoutKey(current.subAgentTasksByChatId, key),
        backgroundTasksByChatId: withoutKey(current.backgroundTasksByChatId, key),
        taskMonitorsByChatId: withoutKey(current.taskMonitorsByChatId, key),
        interruptedTasksByChatId: withoutKey(current.interruptedTasksByChatId, key),
        foregroundExecsByChatId: withoutKey(current.foregroundExecsByChatId, key),
        steeringPromptsByChatId: withoutKey(current.steeringPromptsByChatId, key),
        queuedPromptsByChatId: withoutKey(current.queuedPromptsByChatId, key),
        queueHeldByChatId: withoutKey(current.queueHeldByChatId, key),
        activeStreamingChatIds,
        hydrationByChatId: withoutKey(current.hydrationByChatId, key),
        historyBeforeByChatId: withoutKey(current.historyBeforeByChatId, key),
      };
    });
  },

  clearAll: () => {
    clearAllKeyedChatState();
    set(initialState());
  },

  resetForTests: () => {
    clearAllKeyedChatState();
    set(initialState());
  },
}));

export function getChatStreamSnapshot(workspaceId: string | null, chatId: string | null): ChatStreamState {
  if (!workspaceId || !chatId) return EMPTY_STREAM_STATE;
  return latestStreamStates.get(chatStreamKey(workspaceId, chatId)) ?? EMPTY_STREAM_STATE;
}

export function getChatMessagesSnapshot(workspaceId: string | null, chatId: string | null): readonly StructuredMessage[] {
  if (!workspaceId || !chatId) return EMPTY_MESSAGES;
  return useChatStreamStore.getState().messageArraysByChatId[chatStreamKey(workspaceId, chatId)] ?? EMPTY_MESSAGES;
}

export function hasHydratedChat(workspaceId: string, chatId: string): boolean {
  return useChatStreamStore.getState().chatsById[chatStreamKey(workspaceId, chatId)]?.chat_id === chatId;
}
