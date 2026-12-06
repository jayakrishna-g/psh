/**
 * Zustand-backed React bindings for the desktop chat hot path.
 *
 * The socket transport still lives in `desktopStreamManager`; it mirrors each
 * stream snapshot into `chat-stream-store`, and React components subscribe to
 * narrow Zustand slices from here.
 *
 * **Always prefer the narrowest selector** for the data you actually need.
 * `useStreamState` is `@deprecated` — it subscribes to the whole keyed stream
 * state object, which re-renders the caller on every flush. Use
 * `useChatSummary`, `useChatComposerPreferences`,
 * `useStreamingMessages`, `useStreamingContent`, etc. instead.
 */

import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/shallow';
import { EMPTY_STREAM_STATE } from 'cairnly-runtime-bindings/stream-manager';
import { subagentCommandApproval } from 'cairnly-runtime-bindings/approval';
import type {
  BackgroundTask,
  ChatErrorInfo,
  ChatStatus,
  ChatStreamState,
  ChatUsage,
  ForegroundExec,
  LlmRetryStatus,
  PendingApproval,
  PendingInteraction,
} from 'cairnly-runtime-bindings/stream-manager';
import { getChatTasks } from 'cairnly-runtime-bindings/structured';
import type { StructuredMessage, SubAgentTask } from 'cairnly-runtime-bindings/structured';
import type { ChatSummary, ComposerPreferences, InterruptedTask, QueuedPrompt, SteeringPrompt, TaskMonitor, Todo } from 'cairnly-runtime-bindings/types';
import {
  chatStreamKey,
  EMPTY_QUEUED_PROMPTS,
  EMPTY_STEERING_PROMPTS,
  EMPTY_TODOS,
  EMPTY_MESSAGES,
  getChatStreamSnapshot,
  getStreamingContentSnapshot,
  subscribeChatStreamState,
  subscribeStreamingContent,
  type StreamingContentSnapshot,
  useChatStreamStore,
} from '@/features/chat/state/chat-stream-store';
import { mergeSubAgentGhosts } from '@/features/chat/lib/subagent-ghosts';
import { findOwnBackgroundTask } from '@/features/chat/components/message-bubble/tool-ui/execute-background-status';

export type { ChatStatus, ChatStreamState, ChatUsage, PendingApproval, PendingInteraction };
export type { SubAgentTask };
export type { StreamingContentSnapshot };
export type DesktopChatStatus = ChatStatus;
export type DesktopChatState = ChatStreamState;

/**
 * @deprecated Subscribes to the entire stream-state wrapper object, which
 * re-renders on every flush. Use a narrow hook (`useChatSummary`,
 * `useStreamingMessages`, `useStreamingStatus`, `useChatUsage`, etc.)
 * instead. Kept as a safety net only.
 */
export function useStreamState(workspaceId: string | null, chatId: string | null): ChatStreamState {
  const subscribe = useCallback((listener: () => void) => (
    workspaceId && chatId
      ? subscribeChatStreamState(workspaceId, chatId, listener)
      : () => {}
  ), [chatId, workspaceId]);
  const getSnapshot = useCallback(
    () => getChatStreamSnapshot(workspaceId, chatId),
    [chatId, workspaceId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Narrow selector — returns the `ChatSummary` for a chat. Reference-stable
 * across stream-state flushes that don't actually mutate the chat record.
 */
export function useChatSummary(workspaceId: string | null, chatId: string | null): ChatSummary | null {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore((state) => (
    key ? state.chatsById[key] ?? null : null
  ));
}

/**
 * Narrow selector — just the chat's title. Every agent step's usage report
 * replaces the chat record; a pane or tab that only names the chat should
 * not re-render for it.
 */
export function useChatTitle(workspaceId: string | null, chatId: string | null): string | null {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore((state) => (
    key ? state.chatsById[key]?.title ?? null : null
  ));
}

/** Narrow selector — whether the chat has a plan waiting for review. */
export function useChatHasPendingPlan(workspaceId: string | null, chatId: string | null): boolean {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore((state) => (
    key ? Boolean(state.chatsById[key]?.pending_plan_slug) : false
  ));
}

/**
 * Narrow selector — returns just `chat.composer_preferences`. Use when only
 * the composer settings matter (saves a render on every other chat-record
 * field change).
 */
export function useChatComposerPreferences(
  workspaceId: string | null,
  chatId: string | null,
): ComposerPreferences | null {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore((state) => (
    key ? state.chatsById[key]?.composer_preferences ?? null : null
  ));
}

export function useQueuedPrompts(
  workspaceId: string | null,
  chatId: string | null,
): readonly QueuedPrompt[] {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore((state) => (
    key
      ? state.queuedPromptsByChatId[key] ?? EMPTY_QUEUED_PROMPTS
      : EMPTY_QUEUED_PROMPTS
  ));
}

/** Whether the user's Stop paused this chat's queue until Resume. */
export function useQueueHeld(workspaceId: string | null, chatId: string | null): boolean {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore(state => key ? state.queueHeldByChatId[key] === true : false);
}

/** Cursor for the chat's earlier turns that are not loaded yet; null once all are. */
export function useHistoryBefore(workspaceId: string | null, chatId: string | null): string | null {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore(state => key ? state.historyBeforeByChatId[key] ?? null : null);
}

export function useSteeringPrompts(workspaceId: string | null, chatId: string | null): readonly SteeringPrompt[] {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore(state => key ? state.steeringPromptsByChatId[key] ?? EMPTY_STEERING_PROMPTS : EMPTY_STEERING_PROMPTS);
}

type MessagesSlice = {
  messages: readonly StructuredMessage[];
  streamingMessageId: string | null;
};

export function useStreamingMessages(workspaceId: string | null, chatId: string | null): MessagesSlice {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  // Piece I: `useShallow` lets us subscribe to multiple slices with a
  // single hook call. After Piece C the inner refs are stable across
  // streaming deltas, so the shallow comparator short-circuits without
  // allocating a wrapper object per render.
  return useChatStreamStore(
    useShallow((state) => ({
      messages: key
        ? state.messageArraysByChatId[key] ?? EMPTY_MESSAGES
        : EMPTY_MESSAGES,
      streamingMessageId: key
        ? state.streamingMessageIdByChatId[key] ?? null
        : null,
    })),
  );
}

/**
 * Per-RAF snapshot of the in-flight assistant message's content. The
 * `StreamingMessageBubble` wrapper subscribes here so that streaming-content
 * updates re-render only the trailing bubble — not the whole transcript.
 */
export function useStreamingContent(
  workspaceId: string | null,
  chatId: string | null,
  enabled = true,
): StreamingContentSnapshot | null {
  const retained = useRef<{ workspaceId: string | null; chatId: string | null; snapshot: StreamingContentSnapshot | null } | null>(null);
  const subscribe = useCallback((listener: () => void) => (
    enabled && workspaceId && chatId
      ? subscribeStreamingContent(workspaceId, chatId, listener)
      : () => {}
  ), [chatId, enabled, workspaceId]);
  const getSnapshot = useCallback(() => {
    if (enabled) return getStreamingContentSnapshot(workspaceId, chatId);
    const previous = retained.current;
    return previous?.workspaceId === workspaceId && previous?.chatId === chatId
      ? previous.snapshot : null;
  }, [chatId, enabled, workspaceId]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  // This is only the mounted view's last paint, not a second stream store.
  // The transport keeps receiving deltas; revealing the view reads it afresh.
  useLayoutEffect(() => { retained.current = { workspaceId, chatId, snapshot }; }, [chatId, snapshot, workspaceId]);
  return snapshot;
}

type StatusSlice = {
  status: ChatStatus;
  error: string | null;
  /** Structured form of `error` for localized rendering; null when unclassified. */
  errorInfo: ChatErrorInfo | null;
  llmRetryStatus: LlmRetryStatus | null;
  isStreaming: boolean;
  /** Wall-clock ms when the active turn started, or null when not streaming. */
  turnStartedAt: number | null;
};

export function useStreamingStatus(workspaceId: string | null, chatId: string | null): StatusSlice {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore(
    useShallow((state) => ({
      status: key ? state.statusByChatId[key] ?? 'idle' : 'idle',
      error: key ? state.errorByChatId[key] ?? null : null,
      errorInfo: key ? state.errorInfoByChatId[key] ?? null : null,
      llmRetryStatus: key ? state.llmRetryStatusByChatId[key] ?? null : null,
      isStreaming: key ? state.workingByChatId[key] ?? false : false,
      turnStartedAt: key ? state.turnStartedAtByChatId[key] ?? null : null,
    })),
  );
}

export function useChatUsage(workspaceId: string | null, chatId: string | null): ChatUsage | null {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore((state) => (
    key ? state.usageByChatId[key] ?? null : null
  ));
}

type ContextUsageSlice = {
  contextTokens: number | null;
  contextWindow: number | null;
  willCompact: boolean | null;
  /** Cumulative tokens the whole chat has consumed. */
  totalTokens: number | null;
  inputTokens: number | null;
  cacheReadTokens: number | null;
};

/**
 * The figures the composer's context indicator shows. Every agent step
 * reports usage, so subscribe here from the indicator itself rather than
 * passing them down; as primitives they only wake it when one of them moves.
 */
export function useChatContextUsage(workspaceId: string | null, chatId: string | null): ContextUsageSlice {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore(
    useShallow((state) => {
      const usage = key ? state.usageByChatId[key] : null;
      return {
        contextTokens: usage?.context_tokens ?? null,
        contextWindow: usage?.context_window ?? null,
        willCompact: usage?.will_compact ?? null,
        totalTokens: key ? state.chatsById[key]?.cumulative_usage?.total_tokens ?? null : null,
        inputTokens: key ? state.chatsById[key]?.cumulative_usage?.input_tokens ?? null : null,
        cacheReadTokens: key ? state.chatsById[key]?.cumulative_usage?.cache_read_tokens ?? null : null,
      };
    }),
  );
}

export function useChatTodos(workspaceId: string | null, chatId: string | null): readonly Todo[] {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore((state) => {
    if (!key) return EMPTY_TODOS;
    return state.todosByChatId[key] ?? EMPTY_TODOS;
  });
}

/** The current pending deferred interaction, whatever its kind. */
export function usePendingDeferred(workspaceId: string | null, chatId: string | null): PendingInteraction | null {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore((state) => (
    key ? state.pendingDeferredByChatId[key] ?? null : null
  ));
}

/**
 * The pending interaction narrowed to the approval kind — the shape the
 * ApprovalSheet renders, including a child command's one-call elicitation.
 * Other elicitation/external-call kinds render elsewhere. Memoize the child
 * projection so the store selector cannot create an unstable render snapshot.
 */
export function usePendingApproval(workspaceId: string | null, chatId: string | null): PendingApproval | null {
  const pending = usePendingDeferred(workspaceId, chatId);
  return useMemo(() => pending?.kind === 'approval'
    ? pending as unknown as PendingApproval
    : subagentCommandApproval(pending), [pending]);
}

/**
 * Live plan-review state for a hydrated chat. `null` means the transcript has
 * not been loaded, allowing sidebar callers to fall back to the chat summary.
 */
export function useLivePlanReviewState(
  workspaceId: string | null,
  chatId: string | null,
): boolean | null {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore((state) => (
    key ? state.planReviewStateByChatId[key] ?? null : null
  ));
}

const EMPTY_TASKS: SubAgentTask[] = [];

export function useSubAgentTasks(workspaceId: string | null, chatId: string | null): SubAgentTask[] {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  const tasks = useChatStreamStore((state) => (
    key ? state.subAgentTasksByChatId[key] : undefined
  ));

  return useMemo(() => {
    if (!tasks || Object.keys(tasks).length === 0) return EMPTY_TASKS;
    return mergeSubAgentGhosts(Object.values(tasks)).sort((a, b) => a.startedAt - b.startedAt);
  }, [tasks]);
}

export function useSubAgentTaskByParent(
  workspaceId: string | null,
  chatId: string | null,
  parentToolCallId: string | null | undefined,
): SubAgentTask | null {
  const tasks = useSubAgentTasks(workspaceId, chatId);
  if (!parentToolCallId) return null;
  return tasks.find((task) => task.parentToolCallId === parentToolCallId) ?? null;
}

const EMPTY_BG_TASKS: readonly BackgroundTask[] = [];
const EMPTY_MONITORS: readonly TaskMonitor[] = [];

export function useTaskMonitors(workspaceId: string | null, chatId: string | null): readonly TaskMonitor[] {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore(state => key ? state.taskMonitorsByChatId[key] ?? EMPTY_MONITORS : EMPTY_MONITORS);
}

const EMPTY_INTERRUPTED: readonly InterruptedTask[] = [];

/** Work an earlier Runtime process was running when it stopped. */
export function useInterruptedTasks(workspaceId: string | null, chatId: string | null): readonly InterruptedTask[] {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore(state => key ? state.interruptedTasksByChatId[key] ?? EMPTY_INTERRUPTED : EMPTY_INTERRUPTED);
}

/** The restart record of the work one tool call started, if it was interrupted. */
export function useInterruptedTaskByToolCall(
  workspaceId: string | null,
  chatId: string | null,
  kind: InterruptedTask['kind'],
  toolCallId: string | null | undefined,
): InterruptedTask | null {
  const tasks = useInterruptedTasks(workspaceId, chatId);
  if (!toolCallId) return null;
  return tasks.find(task => task.kind === kind && task.tool_call_id === toolCallId) ?? null;
}

/** Commands, subagents and monitoring metadata share one task projection. */
export function useTasks(workspaceId: string | null, chatId: string | null) {
  const shells = useBackgroundTasks(workspaceId, chatId);
  const children = useSubAgentTasks(workspaceId, chatId);
  const monitors = useTaskMonitors(workspaceId, chatId);
  const interrupted = useInterruptedTasks(workspaceId, chatId);
  return useMemo(() => getChatTasks(shells, children, monitors, interrupted), [shells, children, monitors, interrupted]);
}

/** Background tasks (run_in_background shells) for a chat — the panel list. */
export function useBackgroundTasks(workspaceId: string | null, chatId: string | null): readonly BackgroundTask[] {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore((state) =>
    key ? (state.backgroundTasksByChatId[key] ?? EMPTY_BG_TASKS) : EMPTY_BG_TASKS,
  );
}

/** The background shell a handed-off `execute` call became. Shell IDs restart
 * whenever the Runtime rebuilds a chat's backend, so the shell must also have
 * been started by this tool call; an older Runtime reports no tool call and
 * is matched by ID alone. Returns the stored entry, so the card re-renders
 * only when that shell's snapshot changes. */
export function useBackgroundTaskById(
  workspaceId: string | null,
  chatId: string | null,
  shellId: string | null | undefined,
  toolCallId?: string | null,
): BackgroundTask | null {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore(useCallback((state) => (
    key ? findOwnBackgroundTask(state.backgroundTasksByChatId[key], shellId, toolCallId) : null
  ), [key, shellId, toolCallId]));
}

/** Count of *running* background tasks — drives the badge number / composer bar.
 *
 * Primitive selector: subscribers re-render only when the count itself
 * changes (a shell starts or stops) — never on the output-growth snapshots
 * the poller emits every few seconds while a shell prints.
 */
export function useBackgroundTaskCount(workspaceId: string | null, chatId: string | null): number {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore(useCallback((state) => {
    const tasks = key ? state.backgroundTasksByChatId[key] : undefined;
    if (!tasks) return 0;
    let running = 0;
    for (const task of tasks) if (task.running) running += 1;
    return running;
  }, [key]));
}

/** Total background tasks (running + finished) for a chat. Same primitive
 * discipline as {@link useBackgroundTaskCount}. */
export function useBackgroundTaskTotal(workspaceId: string | null, chatId: string | null): number {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore(useCallback((state) => {
    const tasks = key ? state.backgroundTasksByChatId[key] : undefined;
    return tasks ? tasks.length : 0;
  }, [key]));
}

/**
 * Running + finished task counts for a chat. The entry-point chip/bar is shown
 * whenever `total > 0` (so quick commands that finish instantly stay reachable),
 * while `running` drives the active styling and label.
 */
export function useBackgroundTaskCounts(workspaceId: string | null, chatId: string | null): {
  running: number;
  total: number;
} {
  const running = useBackgroundTaskCount(workspaceId, chatId);
  const total = useBackgroundTaskTotal(workspaceId, chatId);
  return useMemo(() => ({ running, total }), [running, total]);
}

const EMPTY_FOREGROUND_EXECS: readonly ForegroundExec[] = [];

/** The live foreground exec for one tool call — drives the inline terminal
 * rendered under an in-flight `execute` tool card.
 *
 * The selector returns the matched ENTRY (not the array), so a component
 * only re-renders when *its own* exec updates: `applyExecuteOutput` reuses
 * the existing entry objects for every other exec, keeping their identity
 * stable. Returning the array instead would re-render every mounted
 * terminal on every `execute_output` event. */
export function useForegroundExecByToolCall(
  workspaceId: string | null,
  chatId: string | null,
  toolCallId: string | null,
): ForegroundExec | null {
  return useChatStreamStore(
    useCallback(
      (state) => {
        if (!toolCallId) return null;
        const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
        if (!key) return null;
        const execs = state.foregroundExecsByChatId[key] ?? EMPTY_FOREGROUND_EXECS;
        return execs.find((e) => e.tool_call_id === toolCallId) ?? null;
      },
      [workspaceId, chatId, toolCallId],
    ),
  );
}

const EMPTY_TOOL_CALL_IDS: ReadonlySet<string> = new Set();

/** Tool calls whose command has started executing. The selector returns a
 * primitive signature, so `execute_output` snapshots never re-render the
 * caller — only a command starting or finishing does. */
export function useExecutingToolCallIds(
  workspaceId: string | null,
  chatId: string | null,
): ReadonlySet<string> {
  const signature = useChatStreamStore(
    useCallback(
      (state) => {
        const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
        if (!key) return '';
        const execs = state.foregroundExecsByChatId[key] ?? EMPTY_FOREGROUND_EXECS;
        return execs.flatMap((exec) => (exec.tool_call_id ? [exec.tool_call_id] : [])).join('\u001f');
      },
      [workspaceId, chatId],
    ),
  );
  return useMemo(
    () => (signature ? new Set(signature.split('\u001f')) : EMPTY_TOOL_CALL_IDS),
    [signature],
  );
}

export function useActiveStreamingChatIds(): ReadonlySet<string> {
  return useChatStreamStore((state) => state.activeStreamingChatIds);
}

/**
 * Direct boolean selector — re-renders the caller only when *this chat's*
 * streaming membership flips. Avoids the per-row sidebar re-render storm
 * that came from subscribing to the whole `activeStreamingChatIds` Set.
 */
export function useIsChatStreaming(
  workspaceId: string | null | undefined,
  chatId: string | null | undefined,
): boolean {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  return useChatStreamStore((state) => (
    Boolean(key) && state.activeStreamingChatIds.has(key!)
  ));
}
