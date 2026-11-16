/**
 * StreamManager — per-chat WebSocket streaming state for runtime clients.
 *
 * Responsibilities:
 *  - Own a single `ChatSocket` and (lazily) connect on first use.
 *  - Maintain a per-chat `ChatStreamState` snapshot map.
 *  - Translate `RuntimeStreamEvent`s into `StructuredMessageBuilder`
 *    deltas and emit minimal state patches for subscribers.
 *  - Dedupe handlers across overlapping `send()` calls — the old handler
 *    is removed *before* the new one is attached so events never feed two
 *    builders at once.
 *  - Pre-bind a `pendingAssistantId` per `send()` so the streaming
 *    indicator never points at the prior turn.
 *  - Resume snapshots after reconnect by hydrating the in-flight assistant
 *    via `StructuredMessageBuilder.hydrateFromSnapshot`.
 *
 * Public surface:
 *   getState(chatId) / subscribe(chatId, cb) / subscribeAll(cb)
 *   connect(runtimeUrl) / disconnect()
 *   ensureConnectedAndJoined(chatId)
 *   hydrateFromRecord(chatId, record)
 *   updateChat(chatId, summary)
 *   send(chatId, prompt, prefs, opts?) / cancel(chatId)
 *   openChat(chatId) / closeChat(chatId) / clearChat(chatId)
 *   resumeStream(chatId)
 *   respondToApproval(...) / respondToElicitation(...)
 *   getActiveStreamingIds()
 */

import {
	ChatSocket,
	type ChatEventHandler,
	type ApprovalDecisionWire,
	type QuestionDecisionWire,
	type WorkspaceConfigChangedPayload,
} from './socket.js';

export type { ApprovalDecisionWire, QuestionDecisionWire, SchedulerRunCompletedPayload, SchedulerRunInputRequiredPayload, SchedulerTaskEventPayload, WorkspaceConfigChangedPayload } from './socket.js';
import {
	StructuredMessageBuilder,
	restoreStructuredMessages,
	type StructuredMessage,
	type SubAgentTask,
} from '../chat/structured.js';
import {
	applySubAgentEventToTasks,
	applySubAgentSnapshots,
	mergeSubAgentSnapshot,
	settleDanglingSubAgentTasks,
} from '../chat/sub-agent.js';
import { subagentCommandApproval } from '../chat/approval.js';
import { joinNewerMessages, messagesBeforeWindow, prependHistoryMessages, retireEarlierCompactions } from '../chat/history-window.js';
import type {
	ChatHistoryPage,
	ChatMessageRecord,
	ChatRecord,
	TaskMonitor,
	InterruptedTask,
	ChatSummary,
	ComposerPreferences,
	FollowUp,
	JoinChatAck,
	PendingApprovalCall,
	PendingInteraction,
	PromptAck,
	QueuedPrompt,
	SteeringPrompt,
	SteerQueuedPromptResult,
	ReplayedStreamEvent,
	ResumeStreamAck,
	RuntimeEventMetadata,
	RuntimeStreamEvent,
	StreamResumeCursor,
	StreamSnapshotPayload,
	Todo,
} from '../core/types.js';
import { normalizeTodos } from '../chat/todos.js';
import { scratchRefPartFromWire, type ScratchRefPart } from '../scratchpad/contracts.js';

export type ChatStatus = 'idle' | 'submitted' | 'streaming' | 'done' | 'error';

export type ChatUsage = {
	input_tokens: number;
	output_tokens: number;
	total_tokens: number;
	cache_read_tokens?: number;
	cache_write_tokens?: number;
	context_tokens?: number | null;
	context_window?: number | null;
	context_fraction?: number | null;
	compact_threshold?: number | null;
	will_compact?: boolean | null;
};

// `PendingApproval` / `PendingApprovalCall` / `PendingInteraction` live in
// ../core/types; re-exported here so existing consumers work.
export type { PendingApproval, PendingApprovalCall, PendingInteraction } from '../core/types.js';

/** Map a live deferred event to the unified `PendingInteraction` (or null). */
function pendingDeferredFromEvent(
	eventName: string,
	data: Record<string, unknown>,
): PendingInteraction | null {
	if (eventName === 'approval_request') {
		return {
			kind: 'approval',
			request_id: (data.request_id as string) ?? null,
			tool_calls: (data.tool_calls as PendingApprovalCall[]) ?? [],
		};
	}
	if (eventName === 'elicitation_request') {
		return {
			kind: 'elicitation',
			request_id: (data.elicitation_id as string) ?? null,
			payload: data,
		};
	}
	return null;
}

const LLM_RETRY_CLEARING_EVENTS = new Set([
	'committed_message',
	'done',
	'reasoning_delta',
	'text_delta',
	'tool_call',
	'tool_call_args_delta',
	'tool_error',
	'tool_result',
	'usage',
]);

function finiteOrNull(value: unknown): number | null {
	const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
	return Number.isFinite(number) ? number : null;
}

function textOrNull(value: unknown): string | null {
	return typeof value === 'string' && value.trim() ? value : null;
}

/** The runtime's `rate_limits` (one per provider-reported limit in force), camel-cased. */
export function rateLimitsFromEvent(value: unknown): RateLimitInfo[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		if (!item || typeof item !== 'object') return [];
		const limit = item as Record<string, unknown>;
		const rule = textOrNull(limit.rule);
		if (!rule) return [];
		const cooldown = finiteOrNull(limit.cooldown_until);
		const label = textOrNull(limit.label);
		return [{
			model: textOrNull(limit.model) ?? '',
			...(label ? { label } : {}),
			rule,
			source: textOrNull(limit.source),
			window: textOrNull(limit.window),
			used: finiteOrNull(limit.used),
			limit: finiteOrNull(limit.limit),
			promptTokens: finiteOrNull(limit.prompt_tokens),
			cachedTokens: finiteOrNull(limit.cached_tokens),
			cooldownUntil: cooldown === null ? null : cooldown * 1000,
		}];
	});
}

export function llmRetryStatusFromEvent(
	eventName: string,
	data: Record<string, unknown>,
): LlmRetryStatus | null | undefined {
	if (eventName === 'status' && data.status === 'waiting_for_rate_limit') {
		const message = typeof data.message === 'string' ? data.message : 'The model is rate limited.';
		const seconds = finiteOrNull(data.wait_seconds);
		const resumeAt = finiteOrNull(data.resume_at);
		return {
			message, messages: [message], exhausted: false, retryAttempt: 0, maxRetries: 4,
			waitSeconds: seconds === null ? 0 : Math.max(0, seconds),
			rateLimit: {
				// The runtime's clock: a snapshot replayed later still counts down to the same moment.
				resumeAt: resumeAt !== null ? resumeAt * 1000 : Date.now() + Math.max(0, seconds ?? 0) * 1000,
				limits: rateLimitsFromEvent(data.rate_limits),
			},
		};
	}
	if (eventName === 'status' && data.status === 'switching_model') {
		const from = data.from_model;
		const to = data.to_model;
		if (typeof from !== 'string' || typeof to !== 'string' || !from || !to || from === to) return null;
		const message = typeof data.message === 'string' ? data.message : `Switching to ${to} as ${from} is not reachable`;
		const seconds = Number(data.wait_seconds);
		return { message, messages: [message], switchingModel: { from, to }, exhausted: false,
			retryAttempt: 0, maxRetries: 4, waitSeconds: Number.isFinite(seconds) ? Math.max(0, seconds) : 0 };
	}
	if (eventName === 'status' && data.status === 'waiting_for_connection') {
		const message = typeof data.message === 'string' ? data.message : 'Waiting for network…';
		return { message, messages: [message], exhausted: false, waitingForConnection: true,
			retryAttempt: 0, maxRetries: 4, waitSeconds: 0 };
	}
	if (
		eventName !== 'status'
		|| (data.status !== 'llm_retrying' && data.status !== 'llm_retry_exhausted')
	) return undefined;
	const exhausted = data.status === 'llm_retry_exhausted';
	const retryAttempt = Number(data.retry_attempt);
	const maxRetries = Number(data.max_retries);
	if (
		!Number.isInteger(retryAttempt)
		|| retryAttempt < 1
		|| !Number.isInteger(maxRetries)
		|| maxRetries < retryAttempt
	) return null;
	const waitSeconds = Number(data.wait_seconds);
	const message = typeof data.message === 'string'
		? data.message
		: exhausted
			? `Unable to reach the model after ${maxRetries + 1} attempts.`
			: `Model temporarily unavailable — retrying ${retryAttempt}/${maxRetries}…`;
	return {
		message,
		messages: [message],
		exhausted,
		retryAttempt,
		maxRetries,
		waitSeconds: Number.isFinite(waitSeconds) && waitSeconds >= 0 ? waitSeconds : 0,
	};
}

export function mergeLlmRetryStatus(
	current: LlmRetryStatus | null,
	next: LlmRetryStatus | null,
): LlmRetryStatus | null {
	if (!next) return null;
	if (
		current?.waitingForConnection || next.waitingForConnection
		|| current?.switchingModel || next.switchingModel
		|| current?.rateLimit || next.rateLimit
	) return next;
	if (!current || current.maxRetries !== next.maxRetries || next.retryAttempt < current.retryAttempt) {
		return next;
	}

	const currentMessages = Array.isArray(current.messages) && current.messages.length > 0
		? current.messages
		: [current.message];
	if (next.exhausted) {
		return current.exhausted
			? { ...next, messages: [...currentMessages.slice(0, -1), next.message] }
			: { ...next, messages: [...currentMessages, next.message] };
	}
	if (next.retryAttempt === current.retryAttempt) {
		return {
			...next,
			messages: [...currentMessages.slice(0, -1), next.message],
		};
	}
	return {
		...next,
		messages: [...currentMessages, next.message],
	};
}

export function shouldClearLlmRetryStatus(eventName: string): boolean {
	return eventName === 'status' || LLM_RETRY_CLEARING_EVENTS.has(eventName);
}

export type ChatStreamState = {
	status: ChatStatus;
	messages: StructuredMessage[];
	streamingMessageId: string | null;
	/** Live-only provider retry state; never persisted into chat messages. */
	llmRetryStatus: LlmRetryStatus | null;
	/** Live-only runtime progress shown before the first renderable assistant event. */
	runtimeStatusMessage: string | null;
	activeAutoReviews: Record<string, string>;
	error: string | null;
	/**
	 * Structured form of `error`, when the runtime classified it. Lets the UI
	 * render the failure in the user's language instead of the runtime's
	 * English `error`; null whenever the runtime sent no code.
	 */
	errorInfo: ChatErrorInfo | null;
	chat: ChatSummary | null;
	pendingDeferred: PendingInteraction | null;
	lastUsage: ChatUsage | null;
	activeStreamId: string | null;
	todos: Todo[];
	/**
	 * Per-task accumulator keyed by `task_id` from the runtime's
	 * `sub_agent_event` stream. Independent of `messages`; the side dock
	 * panel and the inline preview inside the parent's `subagent` tool card
	 * both read from here.
	 */
	subAgentTasks: Record<string, SubAgentTask>;
	/** Background tasks (run_in_background shells) for this chat — status +
	 * output tail. Broadcast on change by the runtime, including out of turn
	 * when a task auto-exits or its output grows while idle. */
	backgroundTasks: BackgroundTask[];
	taskMonitors: TaskMonitor[];
	/** Work an earlier Runtime process was running when it stopped. */
	interruptedTasks: InterruptedTask[];
	/** Foreground `execute` commands currently streaming live output. Pushed
	 * by the runtime while a command runs; finished entries are pruned after
	 * a short grace period (their full output lands in the tool result). */
	foregroundExecs: ForegroundExec[];
	/** Runtime-owned FIFO prompts waiting behind the active turn. */
	queuedPrompts: QueuedPrompt[];
	/** The user stopped the chat: queued prompts wait for Resume, and a new
	 * message runs ahead of them. */
	queueHeld: boolean;
	steeringPrompts: SteeringPrompt[];
	/**
	 * Cursor for the turns before `messages` when the chat was opened from its
	 * newest turns (`fetchChat` with `turns`); null once `messages` reach the
	 * start of the chat. `prependHistory` pages them in.
	 */
	historyBefore: string | null;
};

/**
 * A runtime-classified chat failure. `code` is stable and maps to localized
 * copy in the desktop; `detail` is the provider's own wording and is shown
 * untranslated, because only the provider knows what it said.
 */
export type ChatErrorInfo = {
	code: string;
	detail: string | null;
};

/** One provider limit holding a request back, as the runtime reports it. */
export type RateLimitInfo = {
	model: string;
	/** A display name for the model this limit applies to, when the provider gives one. */
	label?: string;
	/** `token_limit`, `concurrency_hard_limit` or `concurrency_limit`. */
	rule: string;
	/** `baseline` or `time_policy`. */
	source: string | null;
	/** The quota window, e.g. `tokens_per_minute`; null for concurrency. */
	window: string | null;
	used: number | null;
	limit: number | null;
	promptTokens: number | null;
	cachedTokens: number | null;
	/** Epoch milliseconds. */
	cooldownUntil: number | null;
};

export type LlmRetryStatus = {
	switchingModel?: { from: string; to: string };
	waitingForConnection?: boolean;
	/** The request waits on the same model until the limit lifts, then continues. */
	rateLimit?: { resumeAt: number; limits: RateLimitInfo[] };
	message: string;
	/** Retry messages observed for the active model request, in attempt order. */
	messages: string[];
	/** True only when the final attempt failed after every retry was observed. */
	exhausted: boolean;
	retryAttempt: number;
	maxRetries: number;
	waitSeconds: number;
};

/** One background shell (run_in_background) surfaced to the status panel. */
export type BackgroundTask = {
	shell_id: string;
	/** OS process ID; absent when connected to an older runtime. */
	pid?: number | null;
	command: string;
	description?: string | null;
	running: boolean;
	stopped?: boolean;
	exit_code: number | null;
	/** Tool call that started this shell. Shell IDs restart whenever the
	 * Runtime rebuilds a chat's backend, so a transcript card matches its own
	 * shell by this, not by ID alone. Absent from older Runtimes. */
	tool_call_id?: string | null;
	/** First-seen epoch seconds (server clock); drives elapsed display. */
	started_at: number | null;
	/** First-seen-finished epoch seconds; null while running. Drives the frozen
	 * run-duration shown for finished shells (ended_at − started_at). */
	ended_at?: number | null;
	/** Tail of combined stdout+stderr. */
	output: string;
	/** Monotonic captured-byte count; advances even when the fixed tail is full. */
	output_revision?: number;
};

/** When a live command moves to the background, on this client's clock.
 * The Runtime's relative ``background_in`` is anchored to receipt, so a remote
 * host's clock skew cannot shift the countdown; ``background_at`` (the host's
 * own epoch seconds) is only a fallback for older Runtimes. */
export function handoffAt(data: Record<string, unknown>, nowMs: number): number | null {
	if (typeof data.background_in === 'number' && Number.isFinite(data.background_in)) {
		return nowMs / 1000 + Math.max(0, data.background_in);
	}
	return typeof data.background_at === 'number' && Number.isFinite(data.background_at) ? data.background_at : null;
}

/** One foreground `execute` command streaming live output to the panel. */
export type ForegroundExec = {
	exec_id: string;
	/** Runtime capability policy, false for foreground-only calls. */
	can_background?: boolean;
	/** Epoch seconds (server clock) at which a still-running command moves to
	 * the background on its own; null once moved or when it never will. */
	background_at?: number | null;
	/** Background shell identity once this execution is transferred. */
	shell_id?: string | null;
	/** Tool-call id of the execute-like call this output belongs to; lets the
	 * transcript attach live output to the right tool card. Null when the
	 * command ran outside a tool call (direct backend use). */
	tool_call_id?: string | null;
	command: string;
	description?: string | null;
	running: boolean;
	exit_code: number | null;
	/** Tail of combined stdout+stderr (capped server-side). */
	output: string;
	/** Client-side epoch ms when the terminal event arrived; drives pruning of
	 * finished entries. Null while running. */
	finishedAtMs?: number | null;
};

/** Keep finished foreground execs visible this long after their terminal
 * event before pruning (their output is already in the tool result). */
const FOREGROUND_EXEC_GRACE_MS = 8_000;
/** Cap on tracked foreground execs so a chatty turn cannot grow state. */
const FOREGROUND_EXEC_MAX = 12;
const MAX_RETIRED_STREAMS_PER_CHAT = 64;

export const EMPTY_STREAM_STATE: ChatStreamState = {
	status: 'idle',
	messages: [],
	streamingMessageId: null,
	llmRetryStatus: null,
	runtimeStatusMessage: null,
	activeAutoReviews: {},
	error: null,
	errorInfo: null,
	chat: null,
	pendingDeferred: null,
	lastUsage: null,
	activeStreamId: null,
	todos: [],
	subAgentTasks: {},
	backgroundTasks: [],
	taskMonitors: [],
	interruptedTasks: [],
	foregroundExecs: [],
	queuedPrompts: [],
	queueHeld: false,
	steeringPrompts: [],
	historyBefore: null,
};

function hasTodoSnapshot(extra: Record<string, unknown> | undefined | null): boolean {
	return Array.isArray(extra?.todos);
}

function todosFromExtra(extra: Record<string, unknown> | undefined | null): Todo[] {
	return normalizeTodos(extra?.todos);
}

function usageFromContextPayload(data: Record<string, unknown>): ChatUsage | null {
	if (data.context_tokens_estimate == null) return null;
	const tokens = Number(data.context_tokens_estimate);
	if (!Number.isFinite(tokens) || tokens < 0) return null;
	const usage: ChatUsage = {
		input_tokens: 0,
		output_tokens: 0,
		total_tokens: 0,
		context_tokens: tokens,
	};
	const contextWindow = Number(data.context_window);
	if (Number.isFinite(contextWindow) && contextWindow > 0) {
		usage.context_window = contextWindow;
	}
	const contextFraction = Number(data.context_fraction);
	if (Number.isFinite(contextFraction) && contextFraction >= 0) {
		usage.context_fraction = contextFraction;
	}
	const compactThreshold = Number(data.compact_threshold);
	if (Number.isFinite(compactThreshold) && compactThreshold > 0) {
		usage.compact_threshold = compactThreshold;
	}
	if (typeof data.will_compact === 'boolean') {
		usage.will_compact = data.will_compact;
	}
	return usage;
}

function usageFromProviderPayload(data: Record<string, unknown>): ChatUsage {
	return {
		input_tokens: Number(data.input_tokens ?? 0) || 0,
		output_tokens: Number(data.output_tokens ?? 0) || 0,
		total_tokens: Number(data.total_tokens ?? 0) || 0,
		cache_read_tokens: Number(data.cache_read_tokens ?? 0) || 0,
		cache_write_tokens: Number(data.cache_write_tokens ?? 0) || 0,
	};
}

function addProviderUsageToChat(chat: ChatSummary | null, usage: ChatUsage): ChatSummary | null {
	if (!chat) return null;
	const previous = chat.cumulative_usage ?? {
		input_tokens: 0,
		output_tokens: 0,
		total_tokens: 0,
	};
	return {
		...chat,
		cumulative_usage: {
			input_tokens: previous.input_tokens + usage.input_tokens,
			output_tokens: previous.output_tokens + usage.output_tokens,
			total_tokens: previous.total_tokens + usage.total_tokens,
			cache_read_tokens: (previous.cache_read_tokens ?? 0) + (usage.cache_read_tokens ?? 0),
			cache_write_tokens: (previous.cache_write_tokens ?? 0) + (usage.cache_write_tokens ?? 0),
		},
	};
}

function mergeContextUsage(previous: ChatUsage | null, contextUsage: ChatUsage): ChatUsage {
	if (!previous) return contextUsage;
	const next: ChatUsage = {
		...previous,
		context_tokens: contextUsage.context_tokens ?? previous.context_tokens,
	};
	const contextWindow = contextUsage.context_window ?? previous.context_window;
	const contextFraction = contextUsage.context_fraction ?? previous.context_fraction;
	const compactThreshold = contextUsage.compact_threshold ?? previous.compact_threshold;
	const willCompact = contextUsage.will_compact ?? previous.will_compact;
	if (contextWindow != null) next.context_window = contextWindow;
	if (contextFraction != null) next.context_fraction = contextFraction;
	if (compactThreshold != null) next.compact_threshold = compactThreshold;
	if (willCompact != null) next.will_compact = willCompact;
	return next;
}

function shouldApplyContextUsage(previous: ChatUsage | null, contextUsage: ChatUsage): boolean {
	const nextTokens = contextUsage.context_tokens;
	const previousTokens = previous?.context_tokens;
	return !(nextTokens === 0 && previousTokens != null && previousTokens > 0);
}

function mergeLiveContextUsage(previous: ChatUsage | null, contextUsage: ChatUsage): ChatUsage {
	if (!shouldApplyContextUsage(previous, contextUsage)) return previous ?? contextUsage;
	return mergeContextUsage(previous, contextUsage);
}

function mergeProviderUsage(previous: ChatUsage | null, providerUsage: ChatUsage): ChatUsage {
	if (!previous) return providerUsage;
	const next: ChatUsage = {
		...providerUsage,
	};
	if (previous.context_tokens != null) next.context_tokens = previous.context_tokens;
	if (previous.context_window != null) next.context_window = previous.context_window;
	if (previous.context_fraction != null) next.context_fraction = previous.context_fraction;
	if (previous.compact_threshold != null) next.compact_threshold = previous.compact_threshold;
	if (previous.will_compact != null) next.will_compact = previous.will_compact;
	return next;
}

export type SendOptions = {
	/** Stable idempotency key for this logical prompt (normally generated). */
	submissionId?: string;
	/**
	 * `continue` resumes the turn that ended early with the assistant message
	 * `parentMessageId` (local or committed id): that message streams on, with
	 * no new user message.
	 */
	mode?: 'append' | 'edit' | 'regenerate' | 'continue';
	parentMessageId?: string | null;
	/**
	 * Sent while a turn runs: `steer` moves it into the running turn as soon as
	 * the Runtime has it (left queued if it cannot be steered); `queue` (the
	 * default) keeps it for after the turn.
	 */
	followUp?: FollowUp;
	llmId?: string | null;
	extraToolServerIds?: string[] | null;
	/**
	 * If true, do not insert an optimistic user bubble. Used by `resumeStream`
	 * and edit/regenerate flows where the user message is already on screen.
	 */
	skipUserMessage?: boolean;
	/** Workspace draft whose typed references should be claimed with this prompt. */
	scratchDraftId?: string;
	/** Ordered, server-issued references present in the submitted prompt. */
	scratchRefs?: ScratchRefPart[];
	/**
	 * Called once when the runtime accepts a prompt to run, before the prompt
	 * is durably saved, so a caller can free its input at once. The result
	 * still says whether it was saved; a caller restores the input if not.
	 */
	onAdmitted?: () => void;
};

export type SendResult =
	| { accepted: true; disposition: 'started' | 'queued' | 'steered' }
	| { accepted: false; error: string };

type Listener = () => void;

export type ChatStreamManagerOptions = {
	onConnectionError?: (error: Error & { code?: string; data?: unknown; terminal?: boolean }) => void;
	onDisconnect?: (reason: string) => void;
	onMcpError?: (data: { workspace_id?: string; server?: string; error?: string }) => void;
	onWorkspaceConfigChanged?: (data: WorkspaceConfigChangedPayload) => void;
	onSchedulerMetric?: (data: import('./socket.js').SchedulerMetricPayload) => void;
	// The socket has carried these three since the scheduler landed, but the
	// manager only ever forwarded the metric, so nothing reached the app: the
	// task list did not refresh on its own, a finished run raised no
	// notification, and a run suspended on a question never announced itself.
	// Every one of those is an absence, which is why it went unnoticed.
	onSchedulerRunCompleted?: (data: import('./socket.js').SchedulerRunCompletedPayload) => void;
	onSchedulerRunInputRequired?: (
		data: import('./socket.js').SchedulerRunInputRequiredPayload,
	) => void;
	onSchedulerTaskEvent?: (data: import('./socket.js').SchedulerTaskEventPayload) => void;
	onChatTitleUpdated?: (data: import('./socket.js').ChatTitleUpdatedPayload) => void;
	onStreamError?: (chatId: string, error: string) => void;
	onStateChange?: (chatId: string, state: ChatStreamState) => void;
	onClearAll?: () => void;
	/** Maximum time between transport admission and durable prompt commit. */
	promptCommitTimeoutMs?: number;
	/** Maximum time a foreground prompt waits to join its chat room. */
	promptAdmissionTimeoutMs?: number;
	/**
	 * Reads a chat's durable record. After a reconnect, chats that were idle
	 * reload it: the Runtime may have run and finished a wakeup turn, or
	 * settled tasks, while this client was not listening.
	 */
	loadChatRecord?: (chatId: string) => Promise<ChatRecord | null>;
};

const DEFAULT_PROMPT_COMMIT_TIMEOUT_MS = 30_000;
const DEFAULT_PROMPT_ADMISSION_TIMEOUT_MS = 35_000;
const PROMPT_ADMISSION_TIMEOUT_ERROR =
	'Runtime connection did not recover before prompt admission. Your draft was preserved.';

type PendingPromptCommit = {
	submissionId: string;
	retryPayloadKey: string | null;
	streamId: string | null;
	resolve: (committed: boolean) => void;
	rollback: () => void;
	timeout: ReturnType<typeof setTimeout>;
};

export type ChatStreamDisconnectOptions = {
	preserveState?: boolean;
};

let assistantIdCounter = 0;
function freshAssistantId(): string {
	assistantIdCounter += 1;
	return `assistant-pending-${Date.now()}-${assistantIdCounter}`;
}

const SUBMISSION_ID_PATTERN = /^sub_[A-Za-z0-9_-]{16,96}$/;

function randomSubmissionId(): string {
	const bytes = new Uint8Array(24);
	globalThis.crypto.getRandomValues(bytes);
	return `sub_${Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')}`;
}

function canonicalSubmissionPayload(
	chatId: string,
	prompt: string,
	composerPreferences: ComposerPreferences,
	opts: SendOptions,
): string {
	return JSON.stringify({
		chatId,
		prompt,
		mode: opts.mode ?? 'append',
		parentMessageId: opts.parentMessageId ?? null,
		harnessMode: composerPreferences.mode ?? null,
		llmId: opts.llmId ?? composerPreferences.llm_id ?? null,
		extraToolServerIds: opts.extraToolServerIds ?? composerPreferences.extra_tool_server_ids ?? [],
		scratchDraftId: opts.scratchDraftId,
		scratchRefs: (opts.scratchRefs ?? []).map(({ scratchType, refId }) => [scratchType, refId]),
	});
}

async function submissionPayloadKey(
	chatId: string,
	prompt: string,
	composerPreferences: ComposerPreferences,
	opts: SendOptions,
): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(canonicalSubmissionPayload(chatId, prompt, composerPreferences, opts)),
	);
	return Array.from(new Uint8Array(digest), (value) => (
		value.toString(16).padStart(2, '0')
	)).join('');
}

type ResolvedSubmissionIdentity = {
	submissionId: string;
	retryPayloadKey: string | null;
};

/** Whether a turn is in flight for the chat (submitted, streaming, or a live stream). */
export function isActiveStreamState(state: ChatStreamState | undefined): boolean {
	return Boolean(
		state &&
		(
			state.status === 'submitted' ||
			state.status === 'streaming' ||
			(Boolean(state.activeStreamId) && state.status !== 'done' && state.status !== 'error')
		),
	);
}

/** Goal-mode notices that carry a transcript row (`message`) to show live. */
const GOAL_NOTICE_EVENTS: ReadonlySet<string> = new Set(['goal_verdict', 'goal_deferred', 'goal_retry', 'goal_failed']);

export class ChatStreamManager {
	private readonly options: ChatStreamManagerOptions;
	private socket: ChatSocket | null = null;
	private readonly fileListeners = new Map<string, Set<(data: import('./socket.js').WorkspaceFilesChangedPayload) => void>>();
	private connectionEpoch = 0;
	private runtimeUrl: string | null = null;
	private socketAuth: Record<string, string> | undefined;
	private connectPromise: Promise<void> | null = null;
	private connectAbortController: AbortController | null = null;

	private builders = new Map<string, StructuredMessageBuilder>();
	private states = new Map<string, ChatStreamState>();
	// Startup errors have no durable user/assistant turn to recover from history.
	private terminalAdmissionSnapshots = new Map<string, StreamSnapshotPayload>();
	// Failed admissions this session already cleared; the Runtime keeps
	// replaying the same snapshot on every join until a newer turn starts.
	private dismissedAdmissionSnapshots = new Map<string, string>();
	private joinedChats = new Set<string>();

	// Per-chat handler currently registered on the socket. We keep a ref so
	// `stop(chatId)` can remove the previous handler before the new one is
	// attached — fixes the "two handlers writing to the same builder" race.
	private liveHandlers = new Map<string, ChatEventHandler>();
	// Ambient (idle-chat) handlers: one per joined chat, attached for the whole
	// time the room is joined. They catch out-of-band events the runtime pushes
	// between turns — `background_tasks` snapshots (incl. the kill rebroadcast),
	// `execute_output` stragglers, and `prompt_queue_updated` — which the live
	// handler does not see because it only exists mid-turn.
	private ambientHandlers = new Map<string, ChatEventHandler>();
	// The last contiguous seq the live handler applied for each chat's stream.
	// A reconnect resumes from it so the runtime replays only missed events;
	// it is dropped whenever the builder stops matching a single seq.
	private streamCursors = new Map<string, StreamResumeCursor>();
	// Live events that arrive between a reconnect and its resume ack. They are
	// applied after the replay or snapshot so the builder sees seq order.
	private resumeHolds = new Map<string, Array<[string, Record<string, unknown>]>>();
	private retiredStreams = new Map<string, Set<string>>();
	private taskElicitations = new Map<string, Map<string, PendingInteraction>>();
	private queuedTurnStarts = new Map<string, { queueId: string; pendingId: string; streamId: string | null; submissionId: string | null }>();
	// Fallback attachment metadata for older Runtimes whose started queue items
	// carry only reference ids. Current Runtimes send the durable content parts.
	private queuedScratchParts = new Map<string, ScratchRefPart[]>();
	private pendingPromptCommits = new Map<string, PendingPromptCommit>();
	private sendAdmissions = new Set<string>();
	// Counts prompts submitted per chat, so a resume answer can tell whether a
	// newer prompt was sent while it was in flight.
	private promptSubmissions = new Map<string, number>();
	private retrySubmissionIds = new Map<string, Map<string, string>>();
	private chatLifecycleEpochs = new Map<string, number>();
	private chatLifecycleAbortReasons = new Map<string, string>();
	private chatLifecycleDiscardEpochs = new Map<string, number>();
	private chatLifecycleAborters = new Map<string, Set<(reason: string) => void>>();

	// Deferred-interaction ids that are no longer pending: answered here, or
	// resolved by the parent stream that delivered them. Guards
	// hydrate/snapshot restores from resurrecting a retired card when a stale
	// chat record (read before another client answered, or before the sidecar
	// cleared) or snapshot races the stream. Unbounded: an evicted id could
	// resurrect, and these are short ids scoped to this session.
	private retiredDeferredIds = new Set<string>();
	// Parent interactions each chat's streams delivered (live event, join ack
	// or resume snapshot), by request id and delivering stream. Only a plain
	// live `done` from the chat's active stream is resolution evidence: a
	// cancelled, interrupted or failed turn, or a stream the runtime marks
	// terminal, can keep a durable approval or a resumable elicitation, and
	// interactions run concurrently while a snapshot names one at most.
	// Without that evidence the card keeps the old behaviour. Hydration never
	// records or retires: an empty state or an older record is no evidence
	// that an interaction resolved, and a record-only interaction has no
	// delivering stream.
	private streamDeferred = new Map<string, Map<string, Set<string | null>>>();

	private retireDeferredId(id: string | null | undefined): void {
		if (id) this.retiredDeferredIds.add(id);
	}

	/**
	 * Record that stream `streamId` delivered a parent interaction. Child
	 * approvals belong to the chat. A request id can be delivered by several
	 * streams (a durable approval re-surfaced after a restart, a late event
	 * from an older stream), so each delivering stream is kept.
	 */
	private noteStreamDeferred(chatId: string, pending: PendingInteraction | null, streamId: string | null): void {
		if (!pending?.request_id || subagentCommandApproval(pending)) return;
		let seen = this.streamDeferred.get(chatId);
		if (!seen) this.streamDeferred.set(chatId, seen = new Map());
		const owners = seen.get(pending.request_id) ?? new Set<string | null>();
		seen.set(pending.request_id, owners.add(streamId));
	}

	/**
	 * A live handler saw `done`/`error`. Only a plain `done` (not marked
	 * cancelled or interrupted) from the chat's active stream proves the
	 * parent interactions that stream delivered resolved; a handler that is
	 * not bound to a stream can pass a late terminal from an older one. An
	 * unknown stream id matches: live handlers already drop other streams.
	 * Interactions only other streams delivered stay tracked.
	 */
	private retireOnLiveTerminal(chatId: string, streamId: string | null, eventName: string, data: Record<string, unknown>): void {
		if (eventName !== 'done' || data.cancelled === true || data.finish_reason === 'interrupted') return;
		const active = this.states.get(chatId)?.activeStreamId ?? null;
		if (active && streamId && active !== streamId) return;
		const ended = streamId ?? active;
		const seen = this.streamDeferred.get(chatId);
		if (!seen) return;
		for (const [id, owners] of seen) {
			if (ended && !owners.has(ended) && !owners.has(null)) continue;
			this.retireDeferredId(id);
			seen.delete(id);
		}
		if (seen.size === 0) this.streamDeferred.delete(chatId);
	}

	/** Note the parent interaction a wire event (request or live snapshot) names, with its stream. */
	private noteDeliveredEvent(chatId: string, eventName: string, data: Record<string, unknown>): void {
		if (typeof data.stream_id !== 'string') return;
		if (eventName === 'stream_snapshot') {
			const status = data.status;
			if (status === 'done' || status === 'error' || data.error) return;
			this.noteStreamDeferred(chatId, (data.pending_deferred as PendingInteraction | null) ?? null, data.stream_id);
			return;
		}
		this.noteStreamDeferred(chatId, pendingDeferredFromEvent(eventName, data), data.stream_id);
	}

	private forgetAnsweredStreamDeferred(id: string): void {
		for (const seen of this.streamDeferred.values()) seen.delete(id);
	}

	/** Drop a restored pending interaction that is already retired. */
	private freshDeferred(pending: PendingInteraction | null | undefined): PendingInteraction | null {
		if (!pending) return null;
		if (pending.request_id && this.retiredDeferredIds.has(pending.request_id)) return null;
		return pending;
	}

	private reconcileDeferredToolResult(chatId: string, eventName: string, data: Record<string, unknown>): void {
		if (eventName !== 'tool_result' && eventName !== 'tool_error') return;
		const current = this.getState(chatId);
		if (current.activeStreamId && data.stream_id && data.stream_id !== current.activeStreamId) return;
		const pending = current.pendingDeferred;
		if (!pending || (pending.kind !== 'approval' && pending.kind !== 'external_call')) return;
		if (!pending.tool_calls?.some(call => call.tool_call_id === data.call_id)) return;
		this.retireDeferredId(pending.request_id);
		if (pending.request_id) this.forgetAnsweredStreamDeferred(pending.request_id);
		this.patchState(chatId, { pendingDeferred: null });
		this.showNextTaskElicitation(chatId);
	}

	private chatListeners = new Map<string, Set<Listener>>();
	private globalListeners = new Set<Listener>();
	private workspaceConfigChangedListeners = new Set<(data: WorkspaceConfigChangedPayload) => void>();

	constructor(options: ChatStreamManagerOptions = {}) {
		this.options = options;
	}

	private async resolveSubmissionIdentity(
		chatId: string,
		prompt: string,
		composerPreferences: ComposerPreferences,
		opts: SendOptions,
	): Promise<ResolvedSubmissionIdentity> {
		if (opts.submissionId) {
			if (!SUBMISSION_ID_PATTERN.test(opts.submissionId)) {
				throw new Error('Invalid prompt submission ID');
			}
			return { submissionId: opts.submissionId, retryPayloadKey: null };
		}

		const payloadKey = await submissionPayloadKey(chatId, prompt, composerPreferences, opts);
		if (opts.scratchDraftId) {
			return { submissionId: `sub_${payloadKey}`, retryPayloadKey: null };
		}

		let chatRetries = this.retrySubmissionIds.get(chatId);
		if (!chatRetries) {
			chatRetries = new Map<string, string>();
			this.retrySubmissionIds.set(chatId, chatRetries);
		}
		const submissionId = chatRetries.get(payloadKey) ?? randomSubmissionId();
		chatRetries.set(payloadKey, submissionId);
		return { submissionId, retryPayloadKey: payloadKey };
	}

	private forgetRetrySubmission(
		chatId: string,
		payloadKey: string | null,
		submissionId: string,
	): void {
		if (!payloadKey) return;
		const chatRetries = this.retrySubmissionIds.get(chatId);
		if (chatRetries?.get(payloadKey) !== submissionId) return;
		chatRetries.delete(payloadKey);
		if (chatRetries.size === 0) this.retrySubmissionIds.delete(chatId);
	}

	private waitForPromptCommit(
		chatId: string,
		submissionId: string,
		retryPayloadKey: string | null,
		rollback: () => void,
	): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			const timeoutMs = Math.max(
				1,
				this.options.promptCommitTimeoutMs ?? DEFAULT_PROMPT_COMMIT_TIMEOUT_MS,
			);
			const timeout = setTimeout(() => {
				this.failPromptCommit(chatId, 'Prompt commit timed out. Your draft was preserved.');
			}, timeoutMs);
			this.pendingPromptCommits.set(chatId, {
				submissionId,
				retryPayloadKey,
				streamId: null,
				resolve,
				rollback,
				timeout,
			});
		});
	}

	private waitForPromptAdmission<T>(operation: Promise<T>): Promise<T> {
		const timeoutMs = Math.max(
			1,
			this.options.promptAdmissionTimeoutMs ?? DEFAULT_PROMPT_ADMISSION_TIMEOUT_MS,
		);
		let timeout: ReturnType<typeof setTimeout> | null = null;
		const timedOut = new Promise<never>((_resolve, reject) => {
			timeout = setTimeout(() => {
				reject(new Error(PROMPT_ADMISSION_TIMEOUT_ERROR));
			}, timeoutMs);
		});
		return Promise.race([operation, timedOut]).finally(() => {
			if (timeout !== null) clearTimeout(timeout);
		});
	}

	private bindPromptCommitStream(chatId: string, submissionId: string, streamId: string): void {
		const pending = this.pendingPromptCommits.get(chatId);
		if (pending?.submissionId === submissionId && pending.streamId == null) {
			pending.streamId = streamId;
		}
	}

	private commitEventMatches(
		chatId: string,
		submissionId: string | undefined,
		streamId: string | undefined,
	): boolean {
		const pending = this.pendingPromptCommits.get(chatId);
		if (!pending || submissionId !== pending.submissionId) return false;
		if (pending.streamId && streamId && streamId !== pending.streamId) return false;
		if (streamId) pending.streamId = streamId;
		return true;
	}

	private settlePromptCommit(chatId: string, committed: boolean): boolean {
		const pending = this.pendingPromptCommits.get(chatId);
		if (!pending) return false;
		clearTimeout(pending.timeout);
		this.pendingPromptCommits.delete(chatId);
		if (committed) {
			this.forgetRetrySubmission(chatId, pending.retryPayloadKey, pending.submissionId);
		}
		if (!committed) pending.rollback();
		pending.resolve(committed);
		return true;
	}

	private failPromptCommit(chatId: string, error: string): boolean {
		if (!this.settlePromptCommit(chatId, false)) return false;
		this.removeLiveHandler(chatId);
		this.patchState(chatId, {
			status: 'error',
			error,
			streamingMessageId: null,
			activeStreamId: null,
		});
		this.options.onStreamError?.(chatId, error);
		return true;
	}

	private failAllPromptCommits(error: string): void {
		for (const chatId of [...this.pendingPromptCommits.keys()]) {
			this.failPromptCommit(chatId, error);
		}
	}

	private abortInFlightAdmission(chatId: string, reason: string, discardState = false): void {
		const abortEpoch = (this.chatLifecycleEpochs.get(chatId) ?? 0) + 1;
		this.chatLifecycleEpochs.set(chatId, abortEpoch);
		this.chatLifecycleAbortReasons.set(chatId, reason);
		if (discardState) this.chatLifecycleDiscardEpochs.set(chatId, abortEpoch);
		else this.chatLifecycleDiscardEpochs.delete(chatId);
		for (const abort of [...(this.chatLifecycleAborters.get(chatId) ?? [])]) {
			abort(reason);
		}
	}

	private waitForChatLifecycle<T>(chatId: string, operation: Promise<T>): Promise<T> {
		let abortOperation: (reason: string) => void = () => {};
		const aborted = new Promise<never>((_resolve, reject) => {
			abortOperation = (reason) => reject(new Error(reason));
		});
		let aborters = this.chatLifecycleAborters.get(chatId);
		if (!aborters) {
			aborters = new Set<(reason: string) => void>();
			this.chatLifecycleAborters.set(chatId, aborters);
		}
		aborters.add(abortOperation);
		return Promise.race([operation, aborted]).finally(() => {
			aborters!.delete(abortOperation);
			if (aborters!.size === 0) this.chatLifecycleAborters.delete(chatId);
		});
	}

	private handleSocketDisconnect(reason: string): void {
		this.connectionEpoch += 1;
		// The runtime deliberately keeps admitted turns alive across transport
		// loss.  Retain optimistic state and reconcile the submission from the
		// join/resume snapshot; rolling back here can duplicate a prompt whose
		// durable commit event was merely lost in transit.
		this.joinedChats.clear();
		// Live turns resume from their seq cursor; until the resume ack lands,
		// park their live events so a replayed gap is applied before them.
		for (const [chatId, state] of this.states) {
			if (state.activeStreamId && this.liveHandlers.has(chatId) && !this.resumeHolds.has(chatId)) {
				this.resumeHolds.set(chatId, []);
			}
		}
		this.options.onDisconnect?.(reason);
	}

	private handleConnectionError(
		error: Error & { code?: string; data?: unknown; terminal?: boolean },
	): void {
		if (error.terminal) {
			this.connectAbortController?.abort(error);
			this.failAllPromptCommits(
				`Runtime connection failed before the prompt commit could be confirmed: ${error.message}. Your draft was preserved.`,
			);
			for (const [chatId, state] of this.states) {
				if (!state.activeStreamId || state.status === 'done' || state.status === 'error') continue;
				// The library will not retry a namespace rejection. Stop claiming
				// progress, but retain the accepted stream identity so a corrected
				// sign-in/version can recover it without resubmitting the prompt.
				// The turn is paused, not over: its tool calls and sub-agents must
				// not be settled, or a recovered stream shows live work as Stopped.
				this.patchState(chatId, {
					status: 'error',
					error: error.message,
					streamingMessageId: null,
					pendingDeferred: null,
				}, { recoverable: true });
			}
		}
		// Notify after cleanup: a host callback may replace this connection.
		this.options.onConnectionError?.(error);
	}

	// ── Connection ────────────────────────────────────────────────────────────

	connect(runtimeUrl: string, auth?: Record<string, string>): Promise<void> {
		if (this.runtimeUrl === runtimeUrl && auth !== undefined) {
			this.socketAuth = { ...auth };
		}
		if (this.runtimeUrl === runtimeUrl && this.socket) {
			this.socket.updateAuth?.(this.socketAuth);
			if (this.socket.connected) return Promise.resolve();
		}
		if (this.connectPromise && this.runtimeUrl === runtimeUrl) {
			return this.connectPromise;
		}
		if (this.runtimeUrl === runtimeUrl && this.socket) {
			const controller = new AbortController();
			this.socket.reconnect?.(this.socketAuth);
			const reconnecting = this.socket.waitUntilConnected(30_000, controller.signal);
			this.connectAbortController = controller;
			this.connectPromise = reconnecting;
			return reconnecting.finally(() => {
				if (this.connectPromise === reconnecting) this.connectPromise = null;
				if (this.connectAbortController === controller) this.connectAbortController = null;
			});
		}

		this.disconnect();
		this.runtimeUrl = runtimeUrl;
		this.socketAuth = auth === undefined ? undefined : { ...auth };
		const controller = new AbortController();

		this.connectPromise = new Promise<void>((resolve, reject) => {
			controller.signal.addEventListener(
				'abort',
				() => reject(new Error('Socket connection was superseded')),
				{ once: true },
			);
			const sock = new ChatSocket({
				url: runtimeUrl,
				auth: this.socketAuth,
				onConnect: () => {
					resolve();
				},
				onError: (err) => {
					this.handleConnectionError(err);
					if (this.connectPromise) reject(err);
				},
				onDisconnect: (reason) => this.handleSocketDisconnect(reason),
				onMcpError: (data) => this.options.onMcpError?.(data),
				onWorkspaceFilesChanged: (data) => {
					for (const listener of this.fileListeners.get(data.workspace_id) ?? []) listener(data);
				},
				onWorkspaceConfigChanged: (data) => this.handleWorkspaceConfigChanged(data),
				onSchedulerMetric: (data) => this.options.onSchedulerMetric?.(data),
				onSchedulerRunCompleted: (data) => this.options.onSchedulerRunCompleted?.(data),
				onSchedulerRunInputRequired: (data) =>
					this.options.onSchedulerRunInputRequired?.(data),
				onSchedulerTaskEvent: (data) => this.options.onSchedulerTaskEvent?.(data),
				onChatTitleUpdated: (data) => this.options.onChatTitleUpdated?.(data),
				onChatPreferencesUpdated: (data) => {
					const { chat } = this.getState(data.chat_id);
					if (!chat || (chat.workspace_id && chat.workspace_id !== data.workspace_id)) return;
					this.updateChat(data.chat_id, {
						...chat,
						composer_preferences: data.composer_preferences,
						metadata: { ...chat.metadata, composer_preferences: data.composer_preferences },
					});
				},
				onReconnect: () => this.handleReconnect(),
				resumeCursor: (chatId) => this.resumeCursor(chatId),
			});
			this.socket = sock;
			for (const workspaceId of this.fileListeners.keys()) sock.watchWorkspaceFiles(workspaceId);
		});
		this.connectAbortController = controller;
		const connecting = this.connectPromise;

		return connecting.finally(() => {
			if (this.connectPromise === connecting) this.connectPromise = null;
			if (this.connectAbortController === controller) this.connectAbortController = null;
		});
	}

	disconnect(options: ChatStreamDisconnectOptions = {}): void {
		this.connectionEpoch += 1;
		const chatIds = new Set([
			...this.states.keys(),
			...this.pendingPromptCommits.keys(),
			...this.sendAdmissions,
		]);
		this.connectAbortController?.abort();
		this.connectAbortController = null;
		const reason = 'Disconnected before the prompt was committed. Your draft was preserved.';
		for (const chatId of chatIds) this.abortInFlightAdmission(chatId, reason, true);
		this.failAllPromptCommits('Disconnected before the prompt was committed. Your draft was preserved.');
		this.socket?.close();
		this.socket = null;
		this.runtimeUrl = null;
		this.socketAuth = undefined;
		this.connectPromise = null;
		this.joinedChats.clear();
		this.liveHandlers.clear();
		this.ambientHandlers.clear();
		this.resumeHolds.clear();
		this.queuedTurnStarts.clear();
		this.queuedScratchParts.clear();
		if (options.preserveState) return;
		this.streamCursors.clear();
		this.retiredStreams.clear();
		this.taskElicitations.clear();
		this.builders.clear();
		this.states.clear();
		this.streamDeferred.clear();
		this.terminalAdmissionSnapshots.clear();
		this.dismissedAdmissionSnapshots.clear();
		for (const chatId of chatIds) {
			this.options.onStateChange?.(chatId, EMPTY_STREAM_STATE);
		}
		this.options.onClearAll?.();
		this.notifyAll();
	}

	get connected(): boolean {
		return this.socket?.connected ?? false;
	}

	watchWorkspaceFiles(
		workspaceId: string,
		listener: (data: import('./socket.js').WorkspaceFilesChangedPayload) => void,
	): () => void {
		let listeners = this.fileListeners.get(workspaceId);
		if (!listeners) {
			listeners = new Set();
			this.fileListeners.set(workspaceId, listeners);
			this.socket?.watchWorkspaceFiles(workspaceId);
		}
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0 && this.fileListeners.get(workspaceId) === listeners) {
				this.fileListeners.delete(workspaceId);
				this.socket?.unwatchWorkspaceFiles(workspaceId);
			}
		};
	}

	onWorkspaceConfigChanged(listener: (data: WorkspaceConfigChangedPayload) => void): () => void {
		this.workspaceConfigChangedListeners.add(listener);
		return () => {
			this.workspaceConfigChangedListeners.delete(listener);
		};
	}

	private handleWorkspaceConfigChanged(data: WorkspaceConfigChangedPayload): void {
		this.options.onWorkspaceConfigChanged?.(data);
		for (const listener of this.workspaceConfigChangedListeners) {
			listener(data);
		}
	}

	private async handleReconnect(): Promise<void> {
		const socket = this.socket;
		const connectionEpoch = this.connectionEpoch;
		const chats = new Set([
			...this.pendingPromptCommits.keys(),
			...[...this.states].filter(([, state]) => state.activeStreamId).map(([chatId]) => chatId),
		]);
		// Watched chats without a stream catch up on work the Runtime finished
		// while this client was disconnected.
		const idleChats = [...this.ambientHandlers.keys()].filter((chatId) => !chats.has(chatId));
		// Each room recovers independently. A missing ACK for one chat must not
		// prevent another chat on the same socket from resuming its stream.
		await Promise.all([
			...idleChats.map((chatId) => this.reconcileIdleChat(chatId, socket, connectionEpoch)),
			...[...chats].map(async (chatId) => {
			const chatEpoch = this.chatLifecycleEpochs.get(chatId) ?? 0;
			const pending = this.pendingPromptCommits.get(chatId);
			const isCurrent = () => this.socket === socket
				&& this.connectionEpoch === connectionEpoch
				&& (this.chatLifecycleEpochs.get(chatId) ?? 0) === chatEpoch;
			try {
				const ack = await this.ensureConnectedAndJoined(chatId);
				if (!isCurrent()) return;
				// Detached tasks belong to the chat, not its active stream. Their
				// change-only broadcasts may have been missed while disconnected.
				socket?.syncBackgroundTasks(chatId);
				if (pending && this.pendingPromptCommits.get(chatId) === pending) {
					if (ack?.snapshot?.submission_id === pending.submissionId) {
						this.applySnapshot(chatId, ack.snapshot);
					}
					const streamId = ack?.active_stream_id ?? pending.streamId;
					if (streamId && this.pendingPromptCommits.get(chatId) === pending) {
						this.patchState(chatId, { activeStreamId: streamId });
						this.bindPromptCommitStream(chatId, pending.submissionId, streamId);
					}
				}
				await this.resumeStream(chatId);
			} catch (err) {
				// An older recovery cannot clear state owned by a new connection,
				// a cancelled turn, or a chat that was closed/cleared meanwhile.
				if (!isCurrent()) return;
				const message = err instanceof Error ? err.message : String(err);
				this.options.onStreamError?.(chatId, message);
				if (pending && this.pendingPromptCommits.get(chatId) === pending) return;
				// The turn is shown as failed; held events must not revive it.
				this.resumeHolds.delete(chatId);
				this.patchState(chatId, {
					status: 'error',
					error: message,
					streamingMessageId: null,
					activeStreamId: null,
				});
			} finally {
				// Whatever the outcome, live events held for this recovery must
				// not stay parked — unless a newer disconnect owns the hold now.
				if (this.socket === socket && this.connectionEpoch === connectionEpoch) {
					this.releaseResumeHold(chatId);
				}
			}
		}),
		]);
	}

	/**
	 * Bring an idle chat up to date after a reconnect. Its durable record holds
	 * any turn that started and finished meanwhile (a task wakeup), the join
	 * reports a turn still running, and the task state is fetched fresh,
	 * because the Runtime only re-sends task state when it changes.
	 */
	private async reconcileIdleChat(
		chatId: string,
		socket: ChatSocket | null,
		connectionEpoch: number,
	): Promise<void> {
		const chatEpoch = this.chatLifecycleEpochs.get(chatId) ?? 0;
		const isCurrent = () => this.socket === socket
			&& this.connectionEpoch === connectionEpoch
			&& (this.chatLifecycleEpochs.get(chatId) ?? 0) === chatEpoch;
		try {
			const record = await this.options.loadChatRecord?.(chatId);
			if (!isCurrent()) return;
			if (record && !isActiveStreamState(this.states.get(chatId))) {
				this.hydrateFromRecord(chatId, record);
			}
			const ack = await this.ensureConnectedAndJoined(chatId);
			if (!isCurrent()) return;
			this.socket?.syncBackgroundTasks(chatId);
			if (ack?.active_stream_id) await this.resumeStream(chatId);
		} catch (err) {
			// The chat stays usable with what it showed; the next open or event
			// reconciles it again.
			if (!isCurrent()) return;
			const message = err instanceof Error ? err.message : String(err);
			this.options.onStreamError?.(chatId, message);
		}
	}

	/**
	 * Ensure the socket is connected and the chat room is joined. Idempotent.
	 * Always await this before emitting a prompt.
	 */
	async ensureConnectedAndJoined(chatId: string): Promise<JoinChatAck | null> {
		const chatEpoch = this.chatLifecycleEpochs.get(chatId) ?? 0;
		const socket = this.socket;
		const assertCurrent = () => {
			if (this.socket !== socket || (this.chatLifecycleEpochs.get(chatId) ?? 0) !== chatEpoch) {
				throw new Error('Chat connection was superseded');
			}
		};
		if (!this.runtimeUrl) {
			throw new Error('StreamManager.connect() must be called before send/openChat');
		}
		if (!this.socket?.connected) {
			await this.waitForChatLifecycle(chatId, this.connect(this.runtimeUrl));
		}
		if (this.joinedChats.has(chatId)) return null;
		assertCurrent();
		const ack = await this.waitForChatLifecycle(chatId, this.socket!.joinChat(chatId));
		assertCurrent();
		this.joinedChats.add(chatId);
		// Attach the ambient handler once per join so background-task snapshots
		// keep flowing between turns (the live handler only exists mid-turn).
		this.attachAmbientHandler(chatId);
		// The join ack's snapshot delivered whatever interaction it names, even
		// when no resume applies it.
		if (ack?.snapshot) this.noteDeliveredEvent(chatId, 'stream_snapshot', ack.snapshot as unknown as Record<string, unknown>);
		// Capture an in-flight stream id from the join ack so we can resume
		// across page reloads even before any event arrives.
		if (ack?.active_stream_id) {
			this.patchState(chatId, { activeStreamId: ack.active_stream_id });
		}
		if (ack?.queued_prompts) {
			this.patchState(chatId, { queuedPrompts: ack.queued_prompts, queueHeld: ack.queue_held === true });
		}
		if (ack?.snapshot && !ack.active_stream_id) {
			const pending = this.pendingPromptCommits.get(chatId);
			if (!this.sendAdmissions.has(chatId) || (pending && pending.submissionId === ack.snapshot.submission_id)) {
				this.restoreTerminalAdmissionError(chatId, ack.snapshot);
			}
		}
		return ack;
	}

	// ── Chat lifecycle ────────────────────────────────────────────────────────

	async openChat(chatId: string): Promise<void> {
		const ack = await this.ensureConnectedAndJoined(chatId);
		// Ensure the ambient handler exists (ensureConnectedAndJoined skips it on
		// an already-joined chat) and pull a fresh background-task snapshot, so a
		// reopened idle chat shows finished shells without waiting for the
		// change-only poll. The reply lands on the ambient handler.
		this.attachAmbientHandler(chatId);
		this.socket?.syncBackgroundTasks(chatId);
		if (ack?.active_stream_id) {
			try {
				await this.resumeStream(chatId);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				this.options.onStreamError?.(chatId, message);
				this.patchState(chatId, {
					status: 'error',
					error: message,
					streamingMessageId: null,
					activeStreamId: null,
				});
			}
		}
	}

	closeChat(chatId: string): void {
		const reason = 'Chat closed before the prompt was committed. Your draft was preserved.';
		this.abortInFlightAdmission(chatId, reason);
		this.failPromptCommit(
			chatId,
			reason,
		);
		this.removeLiveHandler(chatId);
		this.removeAmbientHandler(chatId);
		this.socket?.leaveChat(chatId);
		this.joinedChats.delete(chatId);
		// Out of the room the builder stops following the stream.
		this.streamCursors.delete(chatId);
		this.resumeHolds.delete(chatId);
		// Keep state so re-opening the same chat shows history.
	}

	clearChat(chatId: string): void {
		const reason = 'Chat cleared before the prompt was committed. Your draft was preserved.';
		this.abortInFlightAdmission(chatId, reason, true);
		this.failPromptCommit(
			chatId,
			reason,
		);
		this.removeLiveHandler(chatId);
		this.removeAmbientHandler(chatId);
		this.socket?.leaveChat?.(chatId);
		this.streamCursors.delete(chatId);
		this.resumeHolds.delete(chatId);
		this.taskElicitations.delete(chatId);
		this.retiredStreams.delete(chatId);
		this.builders.delete(chatId);
		this.states.delete(chatId);
		this.streamDeferred.delete(chatId);
		this.terminalAdmissionSnapshots.delete(chatId);
		// Keep this chat's dismissal: closing and reopening it must not revive
		// an error the user already cleared.
		this.joinedChats.delete(chatId);
		this.options.onStateChange?.(chatId, EMPTY_STREAM_STATE);
		this.notify(chatId);
	}

	/** Feed manual compaction into the same transcript builder as streamed compaction. */
	applyCompactionEvent(chatId: string, event: Extract<RuntimeStreamEvent, { type: 'compaction_started' | 'compaction' | 'compaction_finished' }>): void {
		const builder = this.getOrCreateBuilder(chatId);
		builder.applyEvent(event);
		this.patchState(chatId, { messages: builder.getMessages() });
	}

	/**
	 * Replace a chat's state with its durable record. With `keepNewer`, the
	 * record is known to be older than live events that arrived while it was
	 * read: the rows, pending approval and task state those events brought are
	 * kept on top of it. With `replaceEarlier`, earlier turns paged in are
	 * dropped rather than joined (the history they came from was rewritten).
	 */
	hydrateFromRecord(
		chatId: string,
		record: ChatRecord,
		{ keepNewer = false, replaceEarlier = false }: { keepNewer?: boolean; replaceEarlier?: boolean } = {},
	): void {
		// A durable record is not a stream position: resume from a snapshot.
		this.streamCursors.delete(chatId);
		const builder = this.getOrCreateBuilder(chatId);
		const current = this.states.get(chatId);
		const activeState = isActiveStreamState(current) ? current : null;
		let structured = restoreStructuredMessages(record.messages ?? []);
		// A record of the newest turns keeps the earlier turns already paged in,
		// when it starts at one of them, and their cursor with them.
		let historyBefore = record.history_before ?? null;
		const earlier = historyBefore !== null && current && !replaceEarlier
			? messagesBeforeWindow(current.messages, structured)
			: null;
		if (earlier && current) {
			structured = prependHistoryMessages(retireEarlierCompactions(earlier, structured), structured);
			historyBefore = current.historyBefore;
		}
		const newer = keepNewer && current ? current : null;
		// With `replaceEarlier` the record is the transcript; only the other
		// state live events brought is kept.
		if (newer && !replaceEarlier) structured = joinNewerMessages(structured, newer.messages);
		const pendingSubmissionId = this.pendingPromptCommits.get(chatId)?.submissionId;
		const durablePendingUserExists = Boolean(
			pendingSubmissionId
			&& structured.some((message) => (
				message.role === 'user'
				&& message.metadata?.submission_id === pendingSubmissionId
			)),
		);
		// A focus refresh can predate the current admission even in a chat with
		// history. Retain its optimistic turn until its matching user is durable.
		const activeTransientMessages = activeState
			? activeState.messages.filter((message) => (
				message.messageId == null
				&& (message.role === 'assistant' || message.role === 'user')
				&& !(message.role === 'user' && durablePendingUserExists)
			))
			: [];
		const activeAssistantMessages = activeTransientMessages.filter((message) => (
			message.role === 'assistant'
		));
		const activeStreamingMessageId = activeState
			? activeState.streamingMessageId ?? activeAssistantMessages.at(-1)?.id ?? null
			: null;
		builder.reset([...structured, ...activeTransientMessages]);
		// A persisted turn that was cut off mid-call restores with dangling
		// `started`/`running` states. With no live stream to finish them, settle
		// them now so a reopened chat never shows in-flight rows — except a turn
		// suspended on the client (approval across restart): its calls are
		// waiting, not dead, and the re-surfaced card is still asking about them.
		// A suspension that names no calls (elicitation) keeps every call.
		const suspended = activeState ? null : this.freshDeferred(record.pending_deferred);
		if (!activeState && (!suspended || suspended.tool_calls?.length)) {
			builder.settleDanglingToolCalls(new Set(suspended?.tool_calls?.map((call) => call.tool_call_id)));
		}
		const chat: ChatSummary = {
			chat_id: record.chat_id,
			title: record.title,
			status: record.status,
			is_pinned: record.is_pinned,
			metadata: record.metadata ?? {},
			extra: record.extra ?? {},
			composer_preferences: record.composer_preferences,
			model: ((record.extra as Record<string, unknown>)?.model as string | null | undefined) ?? null,
			tool_count: (record as ChatSummary).tool_count ?? 0,
			local_tools: (record as ChatSummary).local_tools ?? [],
			warnings: (record as ChatSummary).warnings ?? [],
			workspace_id: record.workspace_id,
			workspace_root: record.workspace_root,
			client_context: record.client_context,
			cumulative_usage: record.cumulative_usage ?? null,
			context_tokens_estimate: record.context_tokens_estimate ?? null,
			pending_plan_slug: record.pending_plan_slug ?? null,
			created_at: record.created_at,
			updated_at: record.updated_at,
		};
		// The context indicator reads active segment context, not lifetime
		// cumulative usage.
		const contextTokens = record.context_tokens_estimate;
		const lastUsage: ChatUsage | null = typeof contextTokens === 'number'
			? {
				input_tokens: 0,
				output_tokens: 0,
				total_tokens: 0,
				context_tokens: contextTokens,
			}
			: null;
		const activeTodos = activeState?.todos ?? [];
		const activeHasTodoSnapshot = activeState ? hasTodoSnapshot(activeState.chat?.extra) : false;
		const recordHasTodoSnapshot = hasTodoSnapshot(record.extra);
		const recordTodos = todosFromExtra(record.extra);
		const todos = activeTodos.length > 0 || activeHasTodoSnapshot
			? activeTodos
			: recordHasTodoSnapshot
				? recordTodos
				: [];
		this.patchState(chatId, {
			messages: builder.getMessages(),
			status: activeState
				? activeState.status === 'idle'
					? 'streaming'
					: activeState.status
				: 'idle',
			streamingMessageId: activeStreamingMessageId,
			error: activeState ? activeState.error : null,
			chat,
			// No live stream (e.g. reopened after a runtime restart): surface any
			// approval the turn is still suspended on so the card re-renders and
			// the user's response drives the resume path.
			// Nullish-coalesce on the inner value: a live-but-deferred-less active
			// stream falls through to the durable record (fixes the
			// renderer-reload-drops-approval bug). freshDeferred() drops a stale
			// record value already retired this session.
			pendingDeferred: activeState?.pendingDeferred ?? newer?.pendingDeferred ?? this.freshDeferred(record.pending_deferred) ?? null,
			lastUsage: activeState?.lastUsage ?? lastUsage,
			activeStreamId: activeState ? activeState.activeStreamId : null,
			llmRetryStatus: activeState?.llmRetryStatus ?? null,
			todos,
			// Tasks live events updated meanwhile win; the record only seeds the rest.
			subAgentTasks: newer
				? {
					...applySubAgentSnapshots({}, (record.subagent_tasks ?? []).filter((task) => !(task.task_id in newer.subAgentTasks))),
					...newer.subAgentTasks,
				}
				: applySubAgentSnapshots(activeState?.subAgentTasks ?? {}, record.subagent_tasks ?? []),
			// Background tasks are in-memory on the live agent. Seed from the
			// record's snapshot so a reopened/refreshed chat shows running
			// shells immediately; the periodic poll then keeps them live. (The
			// poll only emits on change, so without this a finished or
			// stable-output shell would never appear on a cold reload.)
			taskMonitors: activeState?.taskMonitors ?? newer?.taskMonitors ?? record.task_monitors ?? [],
			interruptedTasks: record.interrupted_tasks ?? activeState?.interruptedTasks ?? [],
			backgroundTasks:
				activeState?.backgroundTasks ??
				newer?.backgroundTasks ??
				(record.background_tasks as BackgroundTask[] | undefined) ??
				[],
			// Foreground execs are turn-ephemeral and never persisted; a
			// rehydrated chat simply starts with none live.
			foregroundExecs: activeState?.foregroundExecs ?? [],
			historyBefore,
		});
		// Child approvals that arrived meanwhile stay queued beside the record's.
		this.applyTaskElicitationQueue(chatId, record.task_elicitations ?? [], !newer);
		const terminalAdmission = this.terminalAdmissionSnapshots.get(chatId);
		// Durable history hydration follows joining on client cold-open paths.
		// Keep the failed admission visible until a newer turn takes ownership.
		if (!activeState && terminalAdmission && current?.error === terminalAdmission.error) {
			this.applySnapshot(chatId, terminalAdmission);
		}
	}

	/**
	 * Earlier turns of a chat opened from its newest ones, fetched with the
	 * `before` cursor. Ignored (false) when the chat's cursor moved meanwhile:
	 * a re-read replaced the window, so the page may no longer join it.
	 */
	prependHistory(chatId: string, before: string, page: ChatHistoryPage): boolean {
		const current = this.states.get(chatId);
		if (!current || current.historyBefore !== before) return false;
		const builder = this.getOrCreateBuilder(chatId);
		// Earlier turns are settled history: a call left started or running in
		// a stopped turn shows as stopped, as it does when hydrated. A call
		// whose background shell still runs is not dead and keeps its state.
		const running = new Set(current.backgroundTasks
			.filter((task) => task.running && task.tool_call_id)
			.map((task) => task.tool_call_id as string));
		const settled = new StructuredMessageBuilder();
		settled.reset(restoreStructuredMessages(page.messages));
		settled.settleDanglingToolCalls(running);
		builder.prepend(settled.getMessages());
		this.patchState(chatId, { messages: builder.getMessages(), historyBefore: page.before });
		return true;
	}

	updateChat(chatId: string, chat: ChatSummary): void {
		const current = this.getState(chatId);
		const preserveLiveTodos = isActiveStreamState(current)
			&& (current.todos.length > 0 || hasTodoSnapshot(current.chat?.extra));
		const todos = preserveLiveTodos
			? current.todos
			: hasTodoSnapshot(chat.extra)
				? todosFromExtra(chat.extra)
				: current.todos;
		const nextChat = preserveLiveTodos
			? { ...chat, extra: { ...(chat.extra ?? {}), todos } }
			: chat;
		this.patchState(chatId, { chat: nextChat, todos });
	}

	// ── Send / cancel ─────────────────────────────────────────────────────────

	/**
	 * Send a prompt. Inserts an optimistic user bubble + a pre-bound
	 * pending assistant slot synchronously so the UI never lags the
	 * network. Returns whether the server durably accepted the prompt.
	 * Stream events continue to fire on subscribers after this resolves.
	 */
	/** Compatibility API for callers that only need admission success. */
	async send(
		chatId: string,
		prompt: string,
		composerPreferences: ComposerPreferences,
		opts: SendOptions = {},
	): Promise<boolean> {
		return (await this.submitPrompt(chatId, prompt, composerPreferences, opts)).accepted;
	}

	async submitPrompt(
		chatId: string,
		prompt: string,
		composerPreferences: ComposerPreferences,
		opts: SendOptions = {},
	): Promise<SendResult> {
		// Install the admission guard before submission-id hashing or room join.
		// A second renderer event must never overwrite the first commit waiter.
		if (this.sendAdmissions.has(chatId)) {
			return { accepted: false, error: 'A prompt submission is already being admitted.' };
		}
		this.sendAdmissions.add(chatId);
		this.promptSubmissions.set(chatId, (this.promptSubmissions.get(chatId) ?? 0) + 1);
		try {
			return await this.sendAdmitted(chatId, prompt, composerPreferences, opts);
		} finally {
			this.sendAdmissions.delete(chatId);
		}
	}

	private async sendAdmitted(
		chatId: string,
		prompt: string,
		composerPreferences: ComposerPreferences,
		opts: SendOptions = {},
	): Promise<SendResult> {
		const admissionEpoch = this.chatLifecycleEpochs.get(chatId) ?? 0;
		const admissionWasAborted = (rollback?: () => void): boolean => {
			if ((this.chatLifecycleEpochs.get(chatId) ?? 0) === admissionEpoch) return false;
			rollback?.();
			const error = this.chatLifecycleAbortReasons.get(chatId)
				?? 'Prompt submission was interrupted. Your draft was preserved.';
			const currentEpoch = this.chatLifecycleEpochs.get(chatId) ?? 0;
			if (this.chatLifecycleDiscardEpochs.get(chatId) !== currentEpoch) {
				this.patchState(chatId, {
					status: 'error',
					error,
					streamingMessageId: null,
					activeStreamId: null,
				});
			}
			return true;
		};
		if (!this.socket && !this.runtimeUrl) {
			const error = 'Runtime URL not set';
			this.patchState(chatId, {
				status: 'error',
				error,
				streamingMessageId: null,
				activeStreamId: null,
			});
			return { accepted: false, error };
		}

		const current = this.getState(chatId);
		if (
			(opts.mode == null || opts.mode === 'append')
			// A held queue waits for Resume; a new message runs ahead of it.
			&& (isActiveStreamState(current) || (current.queuedPrompts.length > 0 && !current.queueHeld))
		) {
			return this.enqueuePrompt(chatId, prompt, composerPreferences, opts);
		}

		// Atomically detach any prior live handler so there is no window in
		// which two handlers feed the same builder.
		this.failPromptCommit(chatId, 'A newer prompt replaced this pending submission.');
		this.stop(chatId);

		const builder = this.getOrCreateBuilder(chatId);
		const messagesBeforeSend = [...builder.getMessages()];
		const rollbackOptimisticMessages = () => {
			builder.reset(messagesBeforeSend);
			if (this.builders.get(chatId) !== builder) return;
			this.patchState(chatId, {
				messages: builder.getMessages(),
				streamingMessageId: null,
			});
		};

		// A resumed turn streams on in its own message, with no user message.
		const resumed = opts.mode === 'continue' && opts.parentMessageId
			? builder.reopenAssistant(opts.parentMessageId)
			: null;
		const resumedId = resumed?.id ?? null;

		// Optimistic user/assistant turn — appears in the caller's tick, before
		// submission-id hashing or any network round-trip.
		const optimisticUserMessage = !opts.skipUserMessage && opts.mode !== 'continue'
			? builder.addUserMessage(prompt, opts.scratchRefs)
			: null;

		// Pre-bind a fresh assistant slot. Subsequent deltas fill *this*
		// id, never the previous turn's bubble.
		let pendingId = resumedId ?? freshAssistantId();
		if (!resumedId) builder.setPendingAssistantId(pendingId);

		this.patchState(chatId, {
			status: 'submitted',
			error: null,
			messages: builder.getMessages(),
			streamingMessageId: pendingId,
			llmRetryStatus: null,
			pendingDeferred: null,
		});
		this.showNextTaskElicitation(chatId);

		let identity: ResolvedSubmissionIdentity;
		try {
			identity = await this.resolveSubmissionIdentity(chatId, prompt, composerPreferences, opts);
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			rollbackOptimisticMessages();
			this.patchState(chatId, {
				status: 'error',
				error,
				streamingMessageId: null,
				activeStreamId: null,
			});
			return { accepted: false, error };
		}
		const { submissionId, retryPayloadKey } = identity;
		const forgetRetryIdentity = () => {
			this.forgetRetrySubmission(chatId, retryPayloadKey, submissionId);
		};
		if (admissionWasAborted(rollbackOptimisticMessages)) {
			forgetRetryIdentity();
			return {
				accepted: false,
				error: this.getState(chatId).error ?? 'Prompt submission was interrupted.',
			};
		}

		try {
			await this.waitForPromptAdmission(this.ensureConnectedAndJoined(chatId));
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			forgetRetryIdentity();
			if (admissionWasAborted(rollbackOptimisticMessages)) {
				return { accepted: false, error };
			}
			rollbackOptimisticMessages();
			this.patchState(chatId, {
				status: 'error',
				error,
				messages: builder.getMessages(),
				streamingMessageId: null,
				activeStreamId: null,
			});
			return { accepted: false, error };
		}
		if (admissionWasAborted(rollbackOptimisticMessages)) {
			forgetRetryIdentity();
			return {
				accepted: false,
				error: this.getState(chatId).error ?? 'Prompt submission was interrupted.',
			};
		}

		const socket = this.socket!;
		const promptCommit = this.waitForPromptCommit(
			chatId,
			submissionId,
			retryPayloadKey,
			rollbackOptimisticMessages,
		);
		const promptCommitResult = promptCommit.then<SendResult>((committed) => (
			committed
				? { accepted: true, disposition: 'started' }
					: {
						accepted: false,
						error: this.getState(chatId).error ?? 'Prompt was not durably committed.',
					}
			));
		const admittedPromptCommit = this.pendingPromptCommits.get(chatId)!;
		let activeSubmissionId: string | null = submissionId;
		let boundStreamId: string | null = null;
		let queueManagedTurn = false;

		const handler: ChatEventHandler = (eventName, data) => {
			// Terminal state belongs to the chat-lifetime ambient handler and
			// must not bind or mutate the active turn's stream identity.
			if (eventName === 'background_tasks' || eventName === 'execute_output' || eventName === 'steering_applied' || eventName === 'steering_queue_updated') return;
			if (eventName === 'prompt_queue_updated') {
				this.applyPromptQueueUpdate(chatId, data);
				return;
			}
			if (eventName === 'prompt_started') {
				const started = this.startQueuedPrompt(chatId, builder, data);
				if (!started) return;
				// The handler survives while a queued turn follows the prompt that
				// originally installed it. Promote the queued turn's identities so
				// its events pass the stale-event guards below, while late events
				// from the completed turn remain rejected.
				activeSubmissionId = started.submissionId;
				boundStreamId = started.streamId;
				queueManagedTurn = true;
				pendingId = started.pendingId;
				return;
			}
			// Track active stream id for resume
			const eventStreamId = data.stream_id as string | undefined;
			const eventSubmissionId = data.submission_id as string | undefined;
			if (
				activeSubmissionId
				&& eventSubmissionId
				&& eventSubmissionId !== activeSubmissionId
			) return;
			if (boundStreamId && eventStreamId && eventStreamId !== boundStreamId) return;
			if (eventStreamId) {
				boundStreamId ??= eventStreamId;
				if (activeSubmissionId) {
					this.bindPromptCommitStream(chatId, activeSubmissionId, eventStreamId);
				}
				const cur = this.states.get(chatId);
				if (!cur?.activeStreamId) {
					this.patchState(chatId, { activeStreamId: eventStreamId });
				}
			}
			if (eventName === 'done' || eventName === 'error') {
				this.retireStream(chatId, eventStreamId ?? boundStreamId);
			}
			this.reconcileDeferredToolResult(chatId, eventName, data);

			if (eventName === 'prompt_committed') {
				const roundSlot = this.startInStreamRuntimeTurn(chatId, builder, data);
				if (roundSlot) {
					pendingId = roundSlot;
					return;
				}
				if (queueManagedTurn) {
					// prompt_started is emitted only after the queued user message is
					// durable, so there is no renderer-side commit promise to settle.
					this.patchState(chatId, {
						status: 'streaming',
						error: null,
						messages: builder.getMessages(),
					});
					return;
				}
				if (!this.commitEventMatches(
					chatId,
					eventSubmissionId,
					eventStreamId,
				)) return;
				builder.commitUserMessage(
					String((data as { user_message_id?: unknown }).user_message_id ?? ''),
					optimisticUserMessage?.id,
				);
				this.settlePromptCommit(chatId, true);
				this.patchState(chatId, {
					status: 'streaming',
					error: null,
					messages: builder.getMessages(),
				});
				return;
			}
			if (GOAL_NOTICE_EVENTS.has(eventName)) {
				this.applyGoalNotice(chatId, builder, data);
				return;
			}

			if (this.applyLlmRetryEvent(chatId, eventName, data as Record<string, unknown>)) {
				return;
			}
			this.applyRuntimeStatusEvent(chatId, eventName, data as Record<string, unknown>);

			if (eventName === 'elicitation_request' && subagentCommandApproval(pendingDeferredFromEvent(eventName, data as Record<string, unknown>))) return;
			const deferred = pendingDeferredFromEvent(eventName, data as Record<string, unknown>);
			if (deferred) {
				this.noteStreamDeferred(chatId, deferred, (data.stream_id as string | undefined) ?? boundStreamId ?? null);
				this.patchState(chatId, { pendingDeferred: deferred });
				// approval_request is control-plane only (no message part). An
				// elicitation_request must ALSO reach the structured builder below —
				// it renders the inline elicitation part in the transcript.
				if (deferred.kind === 'approval') return;
			}

			if (eventName === 'usage') {
				const providerUsage = usageFromProviderPayload(data as Record<string, unknown>);
				const current = this.getState(chatId);
				this.patchState(chatId, {
					lastUsage: mergeProviderUsage(
						current.lastUsage,
						providerUsage,
					),
					chat: addProviderUsageToChat(current.chat, providerUsage),
				});
				return;
			}

			if (eventName === 'context_usage') {
				const contextUsage = usageFromContextPayload(data as Record<string, unknown>);
				if (contextUsage) {
					this.patchState(chatId, {
						lastUsage: mergeLiveContextUsage(this.getState(chatId).lastUsage, contextUsage),
					});
				}
				return;
			}

			if (eventName === 'compaction' || eventName === 'compaction_finished') {
				const contextUsage = usageFromContextPayload(data as Record<string, unknown>);
				if (
					contextUsage &&
					contextUsage.context_tokens != null &&
					contextUsage.context_tokens > 0
				) {
					this.patchState(chatId, {
						lastUsage: mergeLiveContextUsage(this.getState(chatId).lastUsage, contextUsage),
					});
				}
			}

			if (eventName === 'sub_agent_event') {
				this.applySubAgentEvent(chatId, data as Record<string, unknown>);
				return;
			}

			if (eventName === 'auto_review') {
				this.applyAutoReviewEvent(chatId, data as Record<string, unknown>);
				return;
			}

			if (eventName === 'todo_state') {
				this.applyTodoState(chatId, data as Record<string, unknown>);
				return;
			}

			const event = { type: eventName, ...data } as RuntimeStreamEvent;
			builder.applyEvent(event);
			const messages = builder.getMessages();

			// `streamingMessageId` always tracks the pending slot. If the
			// server commits a real `message_id`, the builder swaps the
			// stored entry — we update the indicator to track the new id
			// (which may be `pendingId` or the committed id).
			const lastAssistant = messages.filter((m) => m.role === 'assistant').pop();
			const newStreamingId = lastAssistant?.id ?? pendingId;

			if (eventName === 'done') {
				forgetRetryIdentity();
				if (this.failPromptCommit(
					chatId,
					'Prompt ended before its durable commit. Your draft was preserved.',
				)) return;
				if (this.getState(chatId).queuedPrompts.length === 0) {
					this.removeLiveHandler(chatId);
				}
				this.retireOnLiveTerminal(chatId, (data.stream_id as string | undefined) ?? boundStreamId ?? null, 'done', data as Record<string, unknown>);
				this.patchState(chatId, {
					status: 'done',
					messages,
					streamingMessageId: null,
					error: null,
					pendingDeferred: null,
					activeStreamId: null,
				});
				this.showNextTaskElicitation(chatId);
				return;
			}

			if (eventName === 'error') {
				forgetRetryIdentity();
				const rolledBack = this.settlePromptCommit(chatId, false);
				this.removeLiveHandler(chatId);
				const errMsg = (data as Record<string, unknown>).error as string | undefined;
				const errCode = (data as Record<string, unknown>).error_code;
				const errDetail = (data as Record<string, unknown>).error_detail;
				const currentRetryStatus = this.getState(chatId).llmRetryStatus;
				const llmRetryStatus = currentRetryStatus?.exhausted ? currentRetryStatus : null;
				this.options.onStreamError?.(chatId, errMsg ?? 'Unknown runtime error');
				this.retireOnLiveTerminal(chatId, (data.stream_id as string | undefined) ?? boundStreamId ?? null, 'error', data as Record<string, unknown>);
				this.patchState(chatId, {
					status: 'error',
					messages: rolledBack ? builder.getMessages() : messages,
					streamingMessageId: null,
					error: errMsg ?? 'Unknown runtime error',
					errorInfo: typeof errCode === 'string' && errCode
						? { code: errCode, detail: typeof errDetail === 'string' ? errDetail : null }
						: null,
					llmRetryStatus,
					pendingDeferred: null,
					activeStreamId: null,
				});
				this.showNextTaskElicitation(chatId);
				return;
			}

			this.patchState(chatId, {
				status: 'streaming',
				messages,
				streamingMessageId: newStreamingId,
			});
		};

		this.setLiveHandler(chatId, socket, handler);

		try {
			const transportAck = socket.sendPrompt(chatId, prompt, {
				submission_id: submissionId,
				mode: opts.mode,
				// A turn stopped live has no committed id yet: the runtime then
				// resumes the chat's last turn, when that ended early.
				parent_message_id: (opts.mode === 'continue' ? resumed?.messageId : opts.parentMessageId) ?? undefined,
				harness_mode: composerPreferences.mode ?? undefined,
				llm_id: opts.llmId ?? composerPreferences.llm_id ?? undefined,
				extra_tool_server_ids:
					opts.extraToolServerIds ?? composerPreferences.extra_tool_server_ids ?? undefined,
				scratch_draft_id: opts.scratchDraftId,
				scratch_refs: opts.scratchRefs?.map(({ scratchType, refId }) => ({
					scratch_type: scratchType,
					ref_id: refId,
				})),
			});
			const outcome = await Promise.race([
				transportAck.then(
					(ack: PromptAck) => ({ kind: 'ack' as const, ack }),
					() => ({ kind: 'transport_error' as const }),
				),
				promptCommit.then((committed) => ({ kind: 'settled' as const, committed })),
			]);
			if (outcome.kind === 'settled') {
				return outcome.committed
					? { accepted: true, disposition: 'started' }
					: {
						accepted: false,
						error: this.getState(chatId).error ?? 'Prompt was not durably committed.',
					};
			}
			if (outcome.kind === 'transport_error') return promptCommitResult;

			// A commit event, reconnect snapshot, close, clear, cancel, or timeout
			// may have settled this logical submission while its transport ack was
			// delayed. Never let that stale ack mutate the Chat afterward.
			if (this.pendingPromptCommits.get(chatId) !== admittedPromptCommit) {
				return promptCommitResult;
			}
			const ack = outcome.ack;

			if (!ack.accepted) {
				const error = ack.error ?? 'Prompt not accepted';
				forgetRetryIdentity();
				this.settlePromptCommit(chatId, false);
				this.removeLiveHandler(chatId);
				builder.reset(messagesBeforeSend);
				this.options.onStreamError?.(chatId, error);
				this.patchState(chatId, {
					status: 'error',
					error,
					messages: builder.getMessages(),
					streamingMessageId: null,
					activeStreamId: null,
				});
				return { accepted: false, error };
			}
			if (ack.submission_id && ack.submission_id !== submissionId) {
				const error = 'Runtime acknowledged a different prompt submission. Your draft was preserved.';
				this.failPromptCommit(
					chatId,
					error,
				);
				return { accepted: false, error };
			}
			if (ack.stream_id) {
				boundStreamId = ack.stream_id;
				this.bindPromptCommitStream(chatId, submissionId, ack.stream_id);
				this.patchState(chatId, { activeStreamId: ack.stream_id });
			}
			if (ack.snapshot?.submission_id === submissionId) {
				this.applySnapshot(chatId, ack.snapshot);
			}
			try {
				opts.onAdmitted?.();
			} catch {
				// The caller's input handling never decides the prompt's outcome.
			}
			if (ack.prompt_committed && this.pendingPromptCommits.has(chatId)) {
				builder.commitUserMessage(ack.user_message_id ?? '', optimisticUserMessage?.id);
				this.settlePromptCommit(chatId, true);
				this.patchState(chatId, {
					status: 'streaming',
					error: null,
					messages: builder.getMessages(),
				});
			}
			return promptCommitResult;
		} catch {
			return promptCommitResult;
		}
	}

	private async enqueuePrompt(
		chatId: string,
		prompt: string,
		composerPreferences: ComposerPreferences,
		opts: SendOptions,
	): Promise<SendResult> {
		const socket = this.socket;
		const admissionEpoch = this.chatLifecycleEpochs.get(chatId) ?? 0;
		const isCurrent = () => this.socket === socket
			&& (this.chatLifecycleEpochs.get(chatId) ?? 0) === admissionEpoch;
		const interrupted = (): SendResult => ({
			accepted: false,
			error: this.chatLifecycleAbortReasons.get(chatId)
				?? 'Prompt submission was interrupted. Your draft was preserved.',
		});
		try {
			await this.waitForPromptAdmission(this.ensureConnectedAndJoined(chatId));
		} catch (err) {
			if (!isCurrent()) return interrupted();
			const message = err instanceof Error ? err.message : String(err);
			this.patchState(chatId, { error: message });
			this.options.onStreamError?.(
				chatId,
				message,
			);
			return { accepted: false, error: message };
		}
		if (!isCurrent()) return interrupted();

		// A paused queue has no turn-scoped listener. Install one before a
		// future resume so the prompt_started event cannot race the UI.
		if (!this.liveHandlers.has(chatId)) this.attachPostResumeHandler(chatId);
		let identity: ResolvedSubmissionIdentity;
		try {
			identity = await this.resolveSubmissionIdentity(chatId, prompt, composerPreferences, opts);
		} catch (err) {
			if (!isCurrent()) return interrupted();
			const message = err instanceof Error ? err.message : String(err);
			this.patchState(chatId, { error: message });
			return { accepted: false, error: message };
		}
		if (!isCurrent()) return interrupted();
		let ack: PromptAck;
		try {
			ack = await socket!.sendPrompt(chatId, prompt, {
				enqueue: true,
				submission_id: identity.submissionId,
				mode: 'append',
				harness_mode: composerPreferences.mode ?? undefined,
				llm_id: opts.llmId ?? composerPreferences.llm_id ?? undefined,
				extra_tool_server_ids:
					opts.extraToolServerIds ?? composerPreferences.extra_tool_server_ids ?? undefined,
				scratch_draft_id: opts.scratchDraftId,
				scratch_refs: opts.scratchRefs?.map(({ scratchType, refId }) => ({
					scratch_type: scratchType,
					ref_id: refId,
				})),
			});
		} catch (err) {
			if (!isCurrent()) return interrupted();
			const message = err instanceof Error ? err.message : String(err);
			this.patchState(chatId, { error: message });
			this.options.onStreamError?.(
				chatId,
				message,
			);
			return { accepted: false, error: message };
		}
		// Only an unknown transport outcome is retryable with the same ID.
		// Retire it even if the caller stopped or closed the chat before the ACK.
		this.forgetRetrySubmission(chatId, identity.retryPayloadKey, identity.submissionId);
		if (!ack.accepted || !ack.queue_item) {
			const message = ack.error ?? 'Prompt was not queued';
			if (!isCurrent()) return { accepted: false, error: message };
			this.patchState(chatId, { error: message });
			this.options.onStreamError?.(chatId, message);
			return { accepted: false, error: message };
		}
		// The Runtime holds the message now (after a Stop, in its paused queue),
		// so the caller must not keep a draft that would send it twice. A stale
		// lifecycle learns of it from the Runtime's queue update, not this ACK.
		if (!isCurrent()) return { accepted: true, disposition: 'queued' };
		const queueItemAlreadyStarted = this.getOrCreateBuilder(chatId).getMessages().some(
			(message) => message.role === 'user'
				&& message.metadata?.queueId === ack.queue_item!.queue_id,
		);
		if (!queueItemAlreadyStarted && opts.scratchRefs?.length) {
			this.queuedScratchParts.set(ack.queue_item.queue_id, opts.scratchRefs);
		}
		const queued = this.getState(chatId).queuedPrompts;
		if (
			!queueItemAlreadyStarted
			&& !queued.some((item) => item.queue_id === ack.queue_item!.queue_id)
		) {
			this.dismissAdmissionError(chatId);
			this.patchState(chatId, {
				queuedPrompts: [...queued, ack.queue_item],
				error: null,
			});
		} else if (this.getState(chatId).error) {
			this.dismissAdmissionError(chatId);
			this.patchState(chatId, { error: null });
		}
		// Steered only into a running turn: a held queue waits for Resume.
		if (opts.followUp === 'steer' && !queueItemAlreadyStarted
			&& isActiveStreamState(this.getState(chatId))) {
			const steered = await this.steerQueuedPrompt(chatId, ack.queue_item.queue_id);
			if (steered.steered) return { accepted: true, disposition: 'steered' };
		}
		return { accepted: true, disposition: 'queued' };
	}

	/** Move a queued prompt into the running turn. A refusal (or an
	 * unreachable Runtime) is returned to the caller, which shows it next to
	 * the prompt: it is not a failure of the chat's stream. */
	async steerQueuedPrompt(chatId: string, queueId: string): Promise<SteerQueuedPromptResult> {
		if (!this.socket) return { steered: false, reason: 'unavailable' };
		if (!this.liveHandlers.has(chatId)) this.attachPostResumeHandler(chatId);
		try {
			const result = await this.socket.steerQueuedPrompt(chatId, queueId);
			if (result.steered) {
				// The steered message's bubble comes from the Runtime's record.
				this.queuedScratchParts.delete(queueId);
				this.patchState(chatId, {
					queuedPrompts: this.getState(chatId).queuedPrompts.filter(p => p.queue_id !== queueId),
				});
			}
			return result;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return { steered: false, reason: 'unavailable', error: message };
		}
	}

	async removeQueuedPrompt(chatId: string, queueId: string): Promise<boolean> {
		if (!this.socket) return false;
		let removed: boolean;
		try {
			removed = await this.socket.removeQueuedPrompt(chatId, queueId);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.patchState(chatId, { error: message });
			this.options.onStreamError?.(chatId, message);
			return false;
		}
		if (removed) {
			this.queuedScratchParts.delete(queueId);
			this.patchState(chatId, {
				queuedPrompts: this.getState(chatId).queuedPrompts.filter(
					(item) => item.queue_id !== queueId,
				),
			});
		}
		return removed;
	}

	async resumePromptQueue(chatId: string): Promise<boolean> {
		if (!this.socket) return false;
		if (!this.liveHandlers.has(chatId)) this.attachPostResumeHandler(chatId);
		this.patchState(chatId, { queueHeld: false });
		try {
			return await this.socket.resumePromptQueue(chatId);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.patchState(chatId, { error: message });
			this.options.onStreamError?.(chatId, message);
			return false;
		}
	}

	/** Detach the previous stream before a new direct submission takes over. */
	private stop(chatId: string): void {
		this.removeLiveHandler(chatId);
		// The new turn replaces the builder position and must receive its commit
		// immediately, even if the previous stream's resume ACK is still pending.
		this.streamCursors.delete(chatId);
		this.resumeHolds.delete(chatId);
	}

	cancel(chatId: string): void {
		this.abortInFlightAdmission(chatId, 'Prompt cancelled before its durable commit. Your draft was preserved.');
		this.failPromptCommit(chatId, 'Prompt cancelled before its durable commit. Your draft was preserved.');
		if (this.getState(chatId).queuedPrompts.length === 0) {
			this.removeLiveHandler(chatId);
		}
		// Stopping changes the reply locally (stopTurn below), so it no longer
		// equals the stream up to any seq: a later resume must use a snapshot.
		this.streamCursors.delete(chatId);
		this.resumeHolds.delete(chatId);
		this.socket?.cancel(chatId);
		// The Runtime holds the queue until Resume; route the next message to
		// run directly before its queue update arrives.
		const current = this.states.get(chatId);
		if (current?.status === 'streaming' || current?.status === 'submitted') {
			// The cancelled stream won't hear the runtime's closing `done`, which
			// says the user stopped the turn: record that now, so the transcript
			// shows the stopped turn without waiting for a reload.
			const builder = this.builders.get(chatId);
			const stopped = builder?.stopTurn();
			this.patchState(chatId, {
				status: 'idle',
				streamingMessageId: null,
				activeStreamId: null,
				queueHeld: true,
				...(stopped && builder ? { messages: builder.getMessages() } : {}),
			}, { endsTurn: true });
		} else {
			this.patchState(chatId, { queueHeld: true });
		}
	}

	/** Transfer a foreground execution using the runtime's capability policy. */
	backgroundForeground(chatId: string, execId: string): Promise<boolean> {
		if (!this.socket || !this.socket.connected) return Promise.resolve(false);
		return this.socket.backgroundForeground(chatId, execId);
	}

	/** Unsubscribe without stopping the monitored task. */
    stopTask(chatId: string, taskId: string): Promise<boolean> {
        if (!this.socket) return Promise.resolve(false);
        return this.socket.stopTask(chatId, taskId);
    }

	cancelTaskMonitor(chatId: string, taskId: string): Promise<boolean> {
		if (!this.socket) return Promise.resolve(false);
		return this.socket.cancelTaskMonitor(chatId, taskId);
	}

	/** Stop a background shell; task broadcasts remain authoritative. */
	killBackgroundTask(chatId: string, shellId: string): Promise<boolean> {
		if (!this.socket) return Promise.resolve(false);
		return this.socket.killBackgroundTask(chatId, shellId);
	}

	respondToApproval(
		chatId: string,
		requestId: string,
		decisions: Record<string, ApprovalDecisionWire>,
		answers: Record<string, QuestionDecisionWire> = {},
	): void {
		const childApproval = subagentCommandApproval(this.getState(chatId).pendingDeferred);
		if (childApproval?.request_id === requestId) {
			const call = childApproval.tool_calls[0];
			this.respondToElicitation(requestId, 'accept', { approved: decisions[call.tool_call_id]?.approved === true });
			return;
		}
		// If no live handler is attached — e.g. the chat was reopened after a
		// runtime restart, so the approval was rehydrated from the record and
		// there is no active stream — attach one *before* responding. The server
		// resumes the suspended turn and emits its events (text/tool/done) to the
		// chat; without a handler those would be dropped and the UI would freeze.
		if (!this.liveHandlers.has(chatId)) {
			this.attachPostResumeHandler(chatId);
			this.patchState(chatId, { status: 'streaming' });
		}
		this.socket?.respondToApproval(requestId, decisions, answers);
		this.retireDeferredId(requestId);
		this.forgetAnsweredStreamDeferred(requestId);
		this.patchState(chatId, { pendingDeferred: null });
		this.showNextTaskElicitation(chatId);
	}

	respondToElicitation(
		elicitationId: string,
		action: 'accept' | 'decline' | 'cancel',
		content?: Record<string, unknown>,
	): void {
		this.socket?.respondToElicitation(elicitationId, action, content);
		this.retireDeferredId(elicitationId);
		this.forgetAnsweredStreamDeferred(elicitationId);
		// Clear the answered elicitation from whichever chat is parked on it —
		// symmetric with respondToApproval (no chatId in this signature).
		for (const [chatId, state] of this.states) {
			this.taskElicitations.get(chatId)?.delete(elicitationId);
			if (state.pendingDeferred?.kind === 'elicitation' && state.pendingDeferred.request_id === elicitationId) {
				this.patchState(chatId, { pendingDeferred: null });
				this.showNextTaskElicitation(chatId);
			}
		}
	}

	// ── Resume after reconnect ────────────────────────────────────────────────

	async resumeStream(chatId: string): Promise<ResumeStreamAck | null> {
		const state = this.states.get(chatId);
		const streamId = state?.activeStreamId ?? null;
		if (!streamId || !this.socket?.connected) return null;

		const socket = this.socket;
		const connectionEpoch = this.connectionEpoch;
		const chatEpoch = this.chatLifecycleEpochs.get(chatId) ?? 0;
		const submissions = this.promptSubmissions.get(chatId) ?? 0;
		const isSameLifecycle = () => this.socket === socket
			&& this.connectionEpoch === connectionEpoch
			&& (this.chatLifecycleEpochs.get(chatId) ?? 0) === chatEpoch;
		const isCurrent = () => isSameLifecycle() && this.states.get(chatId)?.activeStreamId === streamId;
		// Reconnects already have a hold. Cold joins and explicit resumes need
		// the same gate before awaiting the snapshot, including text/tool events
		// that follow a prompt commit before its resume ACK arrives.
		const hold = this.resumeHolds.get(chatId) ?? [];
		this.resumeHolds.set(chatId, hold);
		if (!this.liveHandlers.has(chatId)) this.attachPostResumeHandler(chatId);
		try {
			let ack: ResumeStreamAck;
			try {
				ack = await this.waitForChatLifecycle(
					chatId,
					socket.resumeStream(chatId, streamId, this.resumeCursor(chatId)?.last_seq ?? null, true),
				);
			} catch (err) {
				if (!isCurrent()) return null;
				// A failed recovery must not replay held events into an incomplete turn.
				this.resumeHolds.delete(chatId);
				throw err;
			}
			if (!isCurrent()) return null;
			// A prompt sent meanwhile owns the chat now. Until its turn starts, the
			// chat can still carry the old stream's id (a stopped turn that a rejoin
			// snapshot restored), so the check above passes. If the old stream has
			// ended, its answer would end the new prompt's turn before it ran: drop it.
			const oldStreamEnded = ack.status !== 'snapshot' || !ack.snapshot
				|| ack.snapshot.status === 'done' || ack.snapshot.status === 'error' || Boolean(ack.snapshot.error);
			if (oldStreamEnded && (this.promptSubmissions.get(chatId) ?? 0) !== submissions) return ack;

			if (ack.status === 'replay' && ack.events) {
				// The runtime sent only what this client missed: feed it through the
				// live handler that built everything up to the cursor.
				this.releaseResumeHold(chatId, ack.events);
			} else if (ack.status === 'snapshot' && ack.snapshot) {
				const snapshot = this.applySnapshot(chatId, ack.snapshot);
				if (this.getState(chatId).activeStreamId === streamId) {
					this.attachPostResumeHandler(chatId, snapshot);
					// The cursor drops held events already covered by the snapshot.
					this.releaseResumeHold(chatId);
				} else {
					this.resumeHolds.delete(chatId);
				}
			} else if (ack.status === 'completed' && ack.snapshot) {
				// applySnapshot owns the final status: an uncommitted completion
				// can fail admission even when the runtime ended it with "done".
				this.resumeHolds.delete(chatId);
				this.applySnapshot(chatId, {
					...ack.snapshot,
					status: ack.snapshot.error || ack.snapshot.status === 'error' ? 'error' : 'done',
				});
			} else {
				this.resumeHolds.delete(chatId);
				this.patchState(chatId, {
					status: 'idle',
					streamingMessageId: null,
					activeStreamId: null,
				});
			}
			return ack;
		} finally {
			// A superseding prompt can own the handler now; release its events,
			// but never touch a hold belonging to another chat/connection lifetime.
			if (isSameLifecycle() && this.resumeHolds.get(chatId) === hold) {
				this.releaseResumeHold(chatId);
			}
		}
	}

	/** This client's position in the chat's active stream, if its builder matches one. */
	private resumeCursor(chatId: string): StreamResumeCursor | null {
		const cursor = this.streamCursors.get(chatId);
		if (!cursor || this.states.get(chatId)?.activeStreamId !== cursor.stream_id) return null;
		return cursor;
	}

	/**
	 * Gate in front of every live handler: parks events while a reconnect is
	 * resuming, drops seq duplicates, and keeps the stream cursor. Returns
	 * whether the handler should apply the event now.
	 */
	private admitLiveEvent(chatId: string, eventName: string, data: Record<string, unknown>): boolean {
		// Record which stream delivered an interaction before the event can be
		// held or dropped as covered by a resume snapshot: that stream's later
		// terminal must still retire it. An older stream's late event only adds
		// that stream as a deliverer; it cannot retire what the active one owns.
		this.noteDeliveredEvent(chatId, eventName, data);
		// Likewise a completing `done`: a resume can discard it as covered.
		if (eventName === 'done' && typeof data.stream_id === 'string') {
			this.retireOnLiveTerminal(chatId, data.stream_id, eventName, data);
		}
		const hold = this.resumeHolds.get(chatId);
		if (hold) {
			hold.push([eventName, data]);
			return false;
		}
		const seq = data.seq;
		const streamId = data.stream_id;
		if (typeof seq !== 'number' || typeof streamId !== 'string') return true;
		const cursor = this.streamCursors.get(chatId);
		if (cursor?.stream_id === streamId) {
			if (seq <= cursor.last_seq) return false;
			if (seq === cursor.last_seq + 1) {
				this.streamCursors.set(chatId, { stream_id: streamId, last_seq: seq });
			} else {
				// A gap: the builder no longer equals "every event up to a seq".
				this.streamCursors.delete(chatId);
			}
			return true;
		}
		if (seq === 1) this.streamCursors.set(chatId, { stream_id: streamId, last_seq: seq });
		else this.streamCursors.delete(chatId);
		return true;
	}

	/** Apply replayed events, then any live events held during the resume, in order. */
	private releaseResumeHold(chatId: string, replay: ReplayedStreamEvent[] = []): void {
		const held = this.resumeHolds.get(chatId) ?? [];
		this.resumeHolds.delete(chatId);
		// The ambient handler is not gated: it already saw every held event live,
		// and those can overlap the replay's tail.
		const heldSeqs = new Set(held.map(([, data]) => data.seq));
		for (const { event, data } of replay) {
			if (!heldSeqs.has(data.seq)) this.ambientHandlers.get(chatId)?.(event, data);
			this.liveHandlers.get(chatId)?.(event, data);
		}
		for (const [eventName, data] of held) {
			// A terminal event detaches the handler; nothing after it applies.
			const handler = this.liveHandlers.get(chatId);
			if (!handler) break;
			handler(eventName, data);
		}
	}

	private setLiveHandler(chatId: string, socket: ChatSocket, handler: ChatEventHandler): void {
		const gated: ChatEventHandler = (eventName, data) => {
			if (this.admitLiveEvent(chatId, eventName, data)) handler(eventName, data);
		};
		this.liveHandlers.set(chatId, gated);
		socket.onChatEvent(chatId, gated);
	}

	/** A newer turn or an explicit clear supersedes a failed admission; a
	 * rejoin that replays the same snapshot must not bring the old error back. */
	private dismissAdmissionError(chatId: string): void {
		const admission = this.terminalAdmissionSnapshots.get(chatId);
		if (!admission) return;
		this.dismissedAdmissionSnapshots.set(chatId, admissionSnapshotKey(admission));
		this.terminalAdmissionSnapshots.delete(chatId);
	}

	private restoreTerminalAdmissionError(chatId: string, snapshot: StreamSnapshotPayload): void {
		if (snapshot.prompt_committed !== false || (snapshot.status !== 'error' && !snapshot.error)) return;
		if (this.dismissedAdmissionSnapshots.get(chatId) === admissionSnapshotKey(snapshot)) return;
		const previous = this.terminalAdmissionSnapshots.get(chatId);
		const current = this.getState(chatId);
		if (isActiveStreamState(current) && current.activeStreamId !== snapshot.stream_id) return;
		if (previous?.stream_id === snapshot.stream_id && previous.seq >= snapshot.seq
			&& current.status === 'error' && current.error === previous.error) return;
		this.applySnapshot(chatId, snapshot);
	}

	private applySnapshot(chatId: string, snapshot: StreamSnapshotPayload): StreamSnapshotPayload {
		const terminal = snapshot.status === 'done' || snapshot.status === 'error' || Boolean(snapshot.error);
		const current = this.getState(chatId);
		const committedUserMessageId = current.messages.find((message) => message.id === current.streamingMessageId)?.turnUserMessageId;
		if (snapshot.prompt_committed === false && committedUserMessageId && current.activeStreamId === snapshot.stream_id) {
			// A commit event can arrive while resume is awaiting an older snapshot.
			// Commitment is irreversible within a stream, even when that snapshot
			// still describes admission rather than the committed turn.
			snapshot = { ...snapshot, prompt_committed: true, user_message_id: committedUserMessageId };
		}
		const pendingCommit = this.pendingPromptCommits.get(chatId);
		const snapshotMatchesPending = Boolean(
			pendingCommit && snapshot.submission_id === pendingCommit.submissionId,
		);
		if (snapshotMatchesPending) {
			this.bindPromptCommitStream(chatId, pendingCommit!.submissionId, snapshot.stream_id);
		}
		const failedPendingCommit = snapshotMatchesPending && terminal && !snapshot.prompt_committed;
		const error = snapshot.error ?? (failedPendingCommit
			? 'Prompt ended before its durable commit. Your draft was preserved.' : null);
		if (failedPendingCommit) {
			this.forgetRetrySubmission(chatId, pendingCommit!.retryPayloadKey, pendingCommit!.submissionId);
			// Roll back before publishing the snapshot so the admission error and
			// its code survive, and the local caller receives that same failure.
			this.failPromptCommit(chatId, error!);
		}
		const builder = this.getOrCreateBuilder(chatId);
		// A failed admission has no user turn to regenerate. Hydrating an
		// assistant row here would let Retry pair it with the previous prompt.
		// Keep the failure in the chat error state, as the live rollback does.
		if (terminal && (snapshot.prompt_committed === false || failedPendingCommit)) {
			this.removeLiveHandler(chatId);
			if (current.activeStreamId === snapshot.stream_id) {
				builder.reset(builder.getMessages().filter((message) => !(
					message.id === current.streamingMessageId
					&& message.role === 'assistant' && message.messageId == null
				)));
			}
			if (error || snapshot.status === 'error') {
				this.terminalAdmissionSnapshots.set(chatId, { ...snapshot, prompt_committed: false, error });
			}
		} else {
			if (snapshot.active_queue_item) {
				this.addQueuedUserMessage(builder, snapshot.active_queue_item);
			}
			builder.hydrateFromSnapshot(snapshot);
		}
		// The builder now equals the stream at snapshot.seq exactly.
		if (snapshot.stream_id && snapshot.status !== 'done' && snapshot.status !== 'error' && !snapshot.error) {
			this.streamCursors.set(chatId, { stream_id: snapshot.stream_id, last_seq: snapshot.seq });
		} else {
			this.streamCursors.delete(chatId);
		}
		if (snapshotMatchesPending && snapshot.prompt_committed) {
			builder.commitUserMessage(snapshot.user_message_id ?? '');
		}
		const messages = builder.getMessages();
		const lastAssistant = messages.filter((m) => m.role === 'assistant').pop();
		const providerUsage = snapshot.last_usage
			? usageFromProviderPayload(snapshot.last_usage as Record<string, unknown>)
			: null;
		const contextUsage = snapshot.last_context_usage
			? usageFromContextPayload(snapshot.last_context_usage)
			: null;
		const currentUsage = current.lastUsage;
		let snapshotUsage = providerUsage
			? mergeProviderUsage(currentUsage, providerUsage)
			: currentUsage;
		if (contextUsage) {
			snapshotUsage = mergeLiveContextUsage(snapshotUsage, contextUsage);
		}
		if (terminal) this.retireStream(chatId, snapshot.stream_id);
		const status: ChatStatus = error || snapshot.status === 'error'
			? 'error'
			: snapshot.status === 'done'
				? 'done'
				: 'streaming';
		// A live snapshot delivers what it names. A terminal one proves nothing
		// resolved: the runtime can mark a stream terminal while keeping a
		// durable approval or a resumable elicitation.
		const snapshotDeferred = terminal
			? null
			: this.freshDeferred(snapshot.pending_deferred as PendingInteraction | null);
		if (!terminal) this.noteStreamDeferred(chatId, snapshotDeferred, snapshot.stream_id ?? null);
		const recoveryStatus = !terminal && snapshot.recovery_status
			? llmRetryStatusFromEvent('status', snapshot.recovery_status) ?? null : null;
		this.patchState(chatId, {
			...(current.chat && recoveryStatus?.switchingModel ? { chat: { ...current.chat,
				composer_preferences: { ...current.chat.composer_preferences, llm_id: recoveryStatus.switchingModel.to } } } : {}),
			status,
			messages,
			streamingMessageId: terminal ? null : lastAssistant?.id ?? null,
			llmRetryStatus: recoveryStatus,
			activeAutoReviews: terminal ? {} : snapshot.active_auto_reviews ?? {},
			subAgentTasks: mergeSubAgentSnapshot(current.subAgentTasks, snapshot.sub_agent_tasks),
			error,
			errorInfo: error && snapshot.error_code ? { code: snapshot.error_code, detail: null } : null,
			activeStreamId: terminal ? null : snapshot.stream_id ?? null,
			lastUsage: snapshotUsage,
			todos: current.todos,
			// Restore any deferred interaction the turn is suspended on so a
			// reconnecting client re-renders the card; clear it on a terminal turn
			// and drop one already retired this session.
			pendingDeferred: snapshotDeferred,
		});
		// Parent snapshots do not contain detached-child approvals. Reconcile
		// the independently received task state regardless of arrival order.
		// With no task snapshot yet, preserve legacy stream-owned approvals.
		if (this.taskElicitations.has(chatId)) this.showNextTaskElicitation(chatId);
		if (snapshotMatchesPending && snapshot.prompt_committed) {
			this.settlePromptCommit(chatId, true);
		}
		return snapshot;
	}

	private attachPostResumeHandler(chatId: string, snapshot?: StreamSnapshotPayload): void {
		this.attachAmbientHandler(chatId);
		// Detach any prior handler then attach a fresh one mirroring the
		// `send()` handler's bookkeeping (no prompt to send this time).
		this.removeLiveHandler(chatId);
		const builder = this.getOrCreateBuilder(chatId);
		const socket = this.socket;
		if (!socket) return;
		let pendingId: string | null = null;
		let boundStreamId = this.getState(chatId).activeStreamId;
		let activeSubmissionId = snapshot?.submission_id ?? null;
		let admissionSnapshot = snapshot?.prompt_committed === false ? snapshot : null;

		const handler: ChatEventHandler = (eventName, data) => {
			// Terminal state belongs to the chat-lifetime ambient handler and
			// must not bind or mutate the active turn's stream identity.
			if (eventName === 'background_tasks' || eventName === 'execute_output' || eventName === 'steering_applied' || eventName === 'steering_queue_updated') return;
			if (eventName === 'prompt_queue_updated') {
				this.applyPromptQueueUpdate(chatId, data);
				return;
			}
			if (eventName === 'prompt_started') {
				const started = this.startQueuedPrompt(chatId, builder, data);
				if (!started) return;
				pendingId = started.pendingId;
				boundStreamId = started.streamId;
				activeSubmissionId = started.submissionId;
				admissionSnapshot = null; // Queued prompts are already durable when started.
				return;
			}
			const eventStreamId = data.stream_id as string | undefined;
			const eventSubmissionId = data.submission_id as string | undefined;
			if (boundStreamId && eventStreamId && eventStreamId !== boundStreamId) return;
			if (activeSubmissionId && eventSubmissionId && eventSubmissionId !== activeSubmissionId) return;
			if (eventName === 'done' || eventName === 'error') {
				this.retireStream(chatId, eventStreamId ?? boundStreamId);
			}
			this.reconcileDeferredToolResult(chatId, eventName, data);
			if (eventName === 'prompt_committed') {
				const roundSlot = this.startInStreamRuntimeTurn(chatId, builder, data);
				if (roundSlot) {
					pendingId = roundSlot;
					return;
				}
				const matchesPendingCommit = this.commitEventMatches(
					chatId,
					eventSubmissionId,
					eventStreamId,
				);
				// A freshly joined client has no local commit waiter. The resumed
				// stream and submission still identify its durable-commit event.
				const matchesAdmission = admissionSnapshot && eventStreamId === boundStreamId
					&& (!activeSubmissionId || eventSubmissionId === activeSubmissionId);
				if (!matchesPendingCommit && !matchesAdmission) return;
				admissionSnapshot = null;
				builder.commitUserMessage(
					String((data as { user_message_id?: unknown }).user_message_id ?? ''),
				);
				if (matchesPendingCommit) this.settlePromptCommit(chatId, true);
				this.patchState(chatId, {
					status: 'streaming',
					error: null,
					messages: builder.getMessages(),
				});
				return;
			}
			if (GOAL_NOTICE_EVENTS.has(eventName)) {
				this.applyGoalNotice(chatId, builder, data);
				return;
			}
			if (eventName === 'error' && admissionSnapshot) {
				const error = typeof data.error === 'string' ? data.error : 'Unknown runtime error';
				const errorCode = typeof data.error_code === 'string' ? data.error_code : null;
				const pendingCommit = this.pendingPromptCommits.get(chatId);
				const failsPendingCommit = pendingCommit && pendingCommit.submissionId === admissionSnapshot.submission_id;
				this.applySnapshot(chatId, {
					...admissionSnapshot,
					seq: typeof data.seq === 'number' ? data.seq : admissionSnapshot.seq,
					status: 'error', error, error_code: errorCode,
				});
				this.patchState(chatId, {
					errorInfo: errorCode ? { code: errorCode, detail: typeof data.error_detail === 'string' ? data.error_detail : null } : null,
				});
				if (!failsPendingCommit) this.options.onStreamError?.(chatId, error);
				return;
			}
			if (eventStreamId) {
				const cur = this.states.get(chatId);
				if (!cur?.activeStreamId) {
					this.patchState(chatId, { activeStreamId: eventStreamId });
				}
			}

			if (this.applyLlmRetryEvent(chatId, eventName, data as Record<string, unknown>)) {
				return;
			}
			this.applyRuntimeStatusEvent(chatId, eventName, data as Record<string, unknown>);

			if (eventName === 'elicitation_request' && subagentCommandApproval(pendingDeferredFromEvent(eventName, data as Record<string, unknown>))) return;
			const deferred = pendingDeferredFromEvent(eventName, data as Record<string, unknown>);
			if (deferred) {
				this.noteStreamDeferred(chatId, deferred, (data.stream_id as string | undefined) ?? boundStreamId ?? null);
				this.patchState(chatId, { pendingDeferred: deferred });
				// approval_request is control-plane only (no message part). An
				// elicitation_request must ALSO reach the structured builder below —
				// it renders the inline elicitation part in the transcript.
				if (deferred.kind === 'approval') return;
			}

			if (eventName === 'usage') {
				const providerUsage = usageFromProviderPayload(data as Record<string, unknown>);
				const current = this.getState(chatId);
				this.patchState(chatId, {
					lastUsage: mergeProviderUsage(
						current.lastUsage,
						providerUsage,
					),
					chat: addProviderUsageToChat(current.chat, providerUsage),
				});
				return;
			}

			if (eventName === 'context_usage') {
				const contextUsage = usageFromContextPayload(data as Record<string, unknown>);
				if (contextUsage) {
					this.patchState(chatId, {
						lastUsage: mergeLiveContextUsage(this.getState(chatId).lastUsage, contextUsage),
					});
				}
				return;
			}

			if (eventName === 'compaction' || eventName === 'compaction_finished') {
				const contextUsage = usageFromContextPayload(data as Record<string, unknown>);
				if (
					contextUsage &&
					contextUsage.context_tokens != null &&
					contextUsage.context_tokens > 0
				) {
					this.patchState(chatId, {
						lastUsage: mergeLiveContextUsage(this.getState(chatId).lastUsage, contextUsage),
					});
				}
			}

			if (eventName === 'sub_agent_event') {
				this.applySubAgentEvent(chatId, data as Record<string, unknown>);
				return;
			}

			if (eventName === 'auto_review') {
				this.applyAutoReviewEvent(chatId, data as Record<string, unknown>);
				return;
			}

			if (eventName === 'todo_state') {
				this.applyTodoState(chatId, data as Record<string, unknown>);
				return;
			}

			const event = { type: eventName, ...data } as RuntimeStreamEvent;
			builder.applyEvent(event);
			const messages = builder.getMessages();
			const lastAssistant = messages.filter((m) => m.role === 'assistant').pop();

			if (eventName === 'done') {
				if (this.getState(chatId).queuedPrompts.length === 0) {
					this.removeLiveHandler(chatId);
				}
				this.retireOnLiveTerminal(chatId, (data.stream_id as string | undefined) ?? boundStreamId ?? null, 'done', data as Record<string, unknown>);
				this.patchState(chatId, {
					status: 'done',
					messages,
					streamingMessageId: null,
					error: null,
					pendingDeferred: null,
					activeStreamId: null,
				});
				this.showNextTaskElicitation(chatId);
				return;
			}

			if (eventName === 'error') {
				this.removeLiveHandler(chatId);
				const errMsg = (data as Record<string, unknown>).error as string | undefined;
				const errCode = (data as Record<string, unknown>).error_code;
				const errDetail = (data as Record<string, unknown>).error_detail;
				const currentRetryStatus = this.getState(chatId).llmRetryStatus;
				const llmRetryStatus = currentRetryStatus?.exhausted ? currentRetryStatus : null;
				this.options.onStreamError?.(chatId, errMsg ?? 'Unknown runtime error');
				this.retireOnLiveTerminal(chatId, (data.stream_id as string | undefined) ?? boundStreamId ?? null, 'error', data as Record<string, unknown>);
				this.patchState(chatId, {
					status: 'error',
					messages,
					streamingMessageId: null,
					error: errMsg ?? 'Unknown runtime error',
					errorInfo: typeof errCode === 'string' && errCode
						? { code: errCode, detail: typeof errDetail === 'string' ? errDetail : null }
						: null,
					llmRetryStatus,
					pendingDeferred: null,
					activeStreamId: null,
				});
				this.showNextTaskElicitation(chatId);
				return;
			}

			this.patchState(chatId, {
				status: 'streaming',
				messages,
				streamingMessageId: lastAssistant?.id ?? pendingId,
			});
		};
		this.setLiveHandler(chatId, socket, handler);
	}

	// ── State (useSyncExternalStore contract) ─────────────────────────────────

	getState(chatId: string): ChatStreamState {
		const state = this.states.get(chatId);
		if (!state) return EMPTY_STREAM_STATE;
		// Defensive: hot reload / older code paths may have stored states
		// without `subAgentTasks`. Normalize once so downstream consumers
		// (Object.values, etc.) never see undefined.
		if (
			!state.subAgentTasks
			|| !state.queuedPrompts
			|| state.llmRetryStatus === undefined
			|| state.runtimeStatusMessage === undefined
			|| state.activeAutoReviews === undefined
		) {
			const normalized: ChatStreamState = {
				...state,
				subAgentTasks: state.subAgentTasks ?? {},
				queuedPrompts: state.queuedPrompts ?? [],
				llmRetryStatus: state.llmRetryStatus ?? null,
				runtimeStatusMessage: state.runtimeStatusMessage ?? null,
				activeAutoReviews: state.activeAutoReviews ?? {},
			};
			this.states.set(chatId, normalized);
			return normalized;
		}
		return state;
	}

	subscribe(chatId: string, cb: Listener): () => void {
		let set = this.chatListeners.get(chatId);
		if (!set) {
			set = new Set();
			this.chatListeners.set(chatId, set);
		}
		set.add(cb);
		return () => {
			set!.delete(cb);
			if (set!.size === 0) this.chatListeners.delete(chatId);
		};
	}

	subscribeAll(cb: Listener): () => void {
		this.globalListeners.add(cb);
		return () => {
			this.globalListeners.delete(cb);
		};
	}

	getActiveStreamingIds(): Set<string> {
		const ids = new Set<string>();
		for (const [chatId, state] of this.states) {
			if (state.status === 'streaming' || state.status === 'submitted') {
				ids.add(chatId);
			}
		}
		return ids;
	}

	// ── Internals ─────────────────────────────────────────────────────────────

	private getOrCreateBuilder(chatId: string): StructuredMessageBuilder {
		let builder = this.builders.get(chatId);
		if (!builder) {
			builder = new StructuredMessageBuilder();
			this.builders.set(chatId, builder);
		}
		return builder;
	}

	private applyPromptQueueUpdate(chatId: string, data: Record<string, unknown>): void {
		const queued = data.queued_prompts;
		const prompts = Array.isArray(queued) ? queued as QueuedPrompt[] : [];
		const held = data.held === true;
		const state = this.getState(chatId);
		const current = state.queuedPrompts;
		// Ambient and live handlers share the same socket event. Publish its
		// projection once regardless of which handler receives it first.
		if (state.queueHeld === held && (current === prompts || (!current.length && !prompts.length))) return;
		this.patchState(chatId, { queuedPrompts: prompts, queueHeld: held });
	}

	/**
	 * A runtime-event turn that starts inside a stream already running -- a
	 * goal's next round. Its marker goes in before that turn's reply, and the
	 * reply gets a slot of its own after it, as a queued wakeup's does. Without
	 * this the commit matches no pending prompt and is dropped, so the round's
	 * reply ran on under the previous one with nothing between them.
	 *
	 * A turn the client sent itself still has its commit pending, and a queued
	 * wakeup's marker is already on screen from `prompt_started`; both are left
	 * to the paths that own them. Returns the new reply slot, or null.
	 */
	private startInStreamRuntimeTurn(
		chatId: string,
		builder: StructuredMessageBuilder,
		data: Record<string, unknown>,
	): string | null {
		const event = data.runtime_event as RuntimeEventMetadata | undefined;
		const userMessageId = typeof data.user_message_id === 'string' ? data.user_message_id : '';
		if (event?.audience !== 'model' || !userMessageId || this.pendingPromptCommits.has(chatId)) return null;
		const shown = builder.getMessages().some((message) => (
			message.id === userMessageId
			|| (message.metadata?.runtime_event as { event_id?: string } | undefined)?.event_id === event.event_id
		));
		if (shown) return null;
		builder.addRuntimeActivity(userMessageId, event, '');
		const pendingId = freshAssistantId();
		builder.setPendingAssistantId(pendingId);
		this.patchState(chatId, {
			status: 'streaming',
			error: null,
			messages: builder.getMessages(),
			streamingMessageId: pendingId,
		});
		return pendingId;
	}

	/**
	 * A goal notice between rounds -- the verdict on the round that just ended,
	 * a retry, a deferral -- as the transcript row the runtime persisted, so
	 * the divider shows live where a reload would put it.
	 */
	private applyGoalNotice(
		chatId: string,
		builder: StructuredMessageBuilder,
		data: Record<string, unknown>,
	): void {
		const record = data.message as ChatMessageRecord | undefined;
		if (!record || typeof record.message_id !== 'string' || !record.message_id) return;
		if (builder.addGoalNotice(record)) this.patchState(chatId, { messages: builder.getMessages() });
	}

	private startQueuedPrompt(chatId: string, builder: StructuredMessageBuilder, data: Record<string, unknown>) {
		const item = data.queue_item as QueuedPrompt | undefined;
		if (!item) return null;
		const streamId = typeof data.stream_id === 'string' ? data.stream_id : null;
		if (streamId && this.retiredStreams.get(chatId)?.has(streamId)) return null;
		const existing = this.queuedTurnStarts.get(chatId);
		this.addQueuedUserMessage(builder, item);
		if (existing?.queueId === item.queue_id && existing.streamId === streamId) {
			this.patchState(chatId, { messages: builder.getMessages() });
			return existing;
		}
		const pendingId = freshAssistantId();
		const started = {
			queueId: item.queue_id, pendingId, streamId,
			submissionId: item.submission_id ?? (data.submission_id as string | undefined) ?? null,
		};
		this.queuedTurnStarts.set(chatId, started);
		builder.setPendingAssistantId(pendingId);
		this.patchState(chatId, {
			status: 'submitted', error: null, messages: builder.getMessages(),
			streamingMessageId: pendingId, llmRetryStatus: null, pendingDeferred: null,
			activeStreamId: streamId,
		});
		// The turn's own interaction ends here; a detached child's approval
		// belongs to the chat and stays visible across turns.
		this.showNextTaskElicitation(chatId);
		return started;
	}

	private addQueuedUserMessage(
		builder: StructuredMessageBuilder,
		item: QueuedPrompt,
	): void {
		if (item.runtime_event?.audience === 'model') {
			builder.addRuntimeActivity(item.user_message_id ?? item.queue_id, item.runtime_event, item.queue_id);
			return;
		}
		const alreadyPresent = builder.getMessages().find((message) => (
			message.role === 'user'
			&& (
				(message.metadata?.queueId === item.queue_id)
				|| Boolean(
					item.user_message_id
					&& (message.messageId === item.user_message_id || message.id === item.user_message_id)
				)
			)
		));
		// Started items carry the Runtime's durable parts, including after a
		// reload or on another client. The cache only supports older Runtimes.
		// An empty list (a duplicate whose durable line is gone) names nothing.
		const scratchParts = Array.isArray(item.user_content_parts) && item.user_content_parts.length
			? item.user_content_parts.map(scratchRefPartFromWire).filter((part): part is ScratchRefPart => part !== null)
			: this.queuedScratchParts.get(item.queue_id);
		this.queuedScratchParts.delete(item.queue_id);
		if (alreadyPresent) {
			if (scratchParts) builder.setUserAttachments(alreadyPresent.id, scratchParts);
			return;
		}
		builder.addUserMessage(item.prompt, scratchParts?.length ? scratchParts : item.image_urls, {
			messageId: item.user_message_id,
			queueId: item.queue_id,
			submissionId: item.submission_id,
		});
	}

	private removeLiveHandler(chatId: string): void {
		const prev = this.liveHandlers.get(chatId);
		if (prev) {
			this.socket?.offChatEvent(chatId, prev);
			this.liveHandlers.delete(chatId);
		}
	}

	private retireStream(chatId: string, streamId: string | null): void {
		if (!streamId) return;
		let retired = this.retiredStreams.get(chatId);
		if (!retired) {
			retired = new Set();
			this.retiredStreams.set(chatId, retired);
		}
		retired.add(streamId);
		if (retired.size > MAX_RETIRED_STREAMS_PER_CHAT) {
			retired.delete(retired.values().next().value!);
		}
	}

	// The chat-lifetime handler owns terminal state both during and between
	// turns; live handlers leave these events alone to avoid duplicate updates.
	private attachAmbientHandler(chatId: string): void {
		if (this.ambientHandlers.has(chatId)) return;
		const socket = this.socket;
		if (!socket) return;
		const handler: ChatEventHandler = (eventName, data) => {
			if (this.socket !== socket || this.ambientHandlers.get(chatId) !== handler) return;
			this.reconcileDeferredToolResult(chatId, eventName, data);
			if (eventName === 'stream_snapshot') {
				// A join snapshot of the known stream is not applied here, but the
				// interaction it names was still delivered by that stream.
				this.noteDeliveredEvent(chatId, eventName, data);
				const snapshot = data as unknown as StreamSnapshotPayload;
				// Known streams use explicit resume; a join can also discover a turn
				// that started in another client while Desktop had no local stream identity.
				const current = this.getState(chatId);
				if (!snapshot.stream_id || current.activeStreamId || isActiveStreamState(current)
					|| this.retiredStreams.get(chatId)?.has(snapshot.stream_id)) return;
				const applied = this.applySnapshot(chatId, snapshot);
				if (this.getState(chatId).activeStreamId === snapshot.stream_id) {
					this.attachPostResumeHandler(chatId, applied);
				}
				return;
			}
			if (eventName === 'elicitation_request') {
				const pending = pendingDeferredFromEvent(eventName, data as Record<string, unknown>);
				if (subagentCommandApproval(pending)) {
					this.applyTaskElicitationQueue(chatId, [data as Record<string, unknown>], false);
				}
			}
			if (eventName === 'steering_queue_updated') {
				const steeringPrompts = Array.isArray(data.steering_prompts) ? data.steering_prompts as SteeringPrompt[] : [];
				const builder = this.getOrCreateBuilder(chatId);
				for (const item of steeringPrompts) {
					if (item.message) builder.applyEvent({ type: 'steering_applied', message: item.message });
				}
				this.patchState(chatId, { steeringPrompts, messages: builder.getMessages() });
				return;
			}
			if (eventName === 'plan_saved' && !this.liveHandlers.has(chatId)) {
				// Between turns: accepting a plan closes its review here (a turn's
				// own plan saves arrive through its live handler).
				const builder = this.getOrCreateBuilder(chatId);
				builder.applyEvent({ ...data, type: 'plan_saved' } as RuntimeStreamEvent);
				this.patchState(chatId, { messages: builder.getMessages() });
				return;
			}
			if (eventName === 'steering_applied') {
				const builder = this.getOrCreateBuilder(chatId);
				builder.applyEvent({ type: 'steering_applied', message: data.message } as RuntimeStreamEvent);
				this.patchState(chatId, { messages: builder.getMessages() });
				return;
			}
			if (eventName === 'prompt_started' && !this.liveHandlers.has(chatId)) {
				// Runtime notifications can start a turn after the prior live
				// handler was removed. Install a new handler and give it the
				// admission event before the following stream deltas arrive.
				this.attachPostResumeHandler(chatId);
				this.liveHandlers.get(chatId)?.(eventName, data);
				return;
			}
			if (eventName === 'background_tasks') {
				const tasks = (data as { tasks?: unknown }).tasks;
				const monitors = (data as { monitors?: unknown }).monitors;
				const interrupted = (data as { interrupted_tasks?: unknown }).interrupted_tasks;
                const children = (data as { subagent_tasks?: import("../core/types.js").SubAgentTaskSnapshot[] }).subagent_tasks;
				this.patchState(chatId, {
					backgroundTasks: Array.isArray(tasks) ? (tasks as BackgroundTask[]) : [],
					...(Array.isArray(monitors) ? { taskMonitors: monitors as TaskMonitor[] } : {}),
					...(Array.isArray(interrupted) ? { interruptedTasks: interrupted as InterruptedTask[] } : {}),
                    ...(Array.isArray(children) ? { subAgentTasks: applySubAgentSnapshots(this.getState(chatId).subAgentTasks, children) } : {}),
				});
				const elicitations = data.task_elicitations;
				if (Array.isArray(elicitations)) this.applyTaskElicitationQueue(chatId, elicitations);
				else if (Array.isArray(children)) this.applyTaskElicitationQueue(chatId,
					children.flatMap(child => child.pending_elicitation ? [child.pending_elicitation] : []), false);
				return;
			}

			if (eventName === 'execute_output') {
				this.applyExecuteOutput(chatId, data as Record<string, unknown>);
				return;
			}
			if (eventName === 'prompt_queue_updated') {
				this.applyPromptQueueUpdate(chatId, data);
			}
		};
		this.ambientHandlers.set(chatId, handler);
		socket.onChatEvent(chatId, handler);
	}

	private applyTaskElicitationQueue(chatId: string, payloads: Record<string, unknown>[], replace = true): void {
		const queue = replace ? new Map<string, PendingInteraction>() : this.taskElicitations.get(chatId) ?? new Map<string, PendingInteraction>();
		for (const payload of payloads) {
			const fresh = this.freshDeferred(pendingDeferredFromEvent('elicitation_request', payload));
			if (fresh && subagentCommandApproval(fresh) && fresh.request_id) queue.set(fresh.request_id, fresh);
		}
		this.taskElicitations.set(chatId, queue);
		this.showNextTaskElicitation(chatId);
	}

	private showNextTaskElicitation(chatId: string): void {
		const current = this.getState(chatId).pendingDeferred;
		const currentChild = subagentCommandApproval(current);
		// An ordinary parent approval or question keeps priority over child work.
		if (current && !currentChild) return;
		const requests = this.taskElicitations.get(chatId);
		const next = (current?.request_id && requests?.get(current.request_id)) || requests?.values().next().value || null;
		if (next?.request_id === current?.request_id) return;
		this.patchState(chatId, { pendingDeferred: next });
	}

	private removeAmbientHandler(chatId: string): void {
		const prev = this.ambientHandlers.get(chatId);
		if (prev) {
			this.socket?.offChatEvent(chatId, prev);
			this.ambientHandlers.delete(chatId);
		}
	}

	getSubAgentTasks(chatId: string): SubAgentTask[] {
		const tasks = this.getState(chatId).subAgentTasks;
		return Object.values(tasks).sort((a, b) => a.startedAt - b.startedAt);
	}

	getSubAgentTask(chatId: string, taskId: string): SubAgentTask | null {
		return this.getState(chatId).subAgentTasks[taskId] ?? null;
	}

	getTodos(chatId: string): Todo[] {
		return this.getState(chatId).todos;
	}

	private applyTodoState(chatId: string, data: Record<string, unknown>): void {
		const todos = normalizeTodos(data.todos);
		const current = this.getState(chatId);
		const chat = current.chat
			? {
				...current.chat,
				extra: {
					...(current.chat.extra ?? {}),
					todos,
				},
			}
			: current.chat;
		this.patchState(chatId, { todos, chat });
	}

	/** Upsert one foreground `execute` live-output event by `exec_id`.
	 *
	 * Every event carries the full accumulated output tail (not a delta), so
	 * a dropped intermediate event is self-healing. Finished entries linger
	 * for a short grace period — long enough for the panel to show the exit
	 * state — then are pruned; the complete output lives in the tool result.
	 */
	private applyExecuteOutput(chatId: string, data: Record<string, unknown>): void {
		const execId = typeof data.exec_id === 'string' ? data.exec_id : null;
		if (!execId) return;
		const current = this.getState(chatId);
		if (current.activeStreamId && typeof data.stream_id === 'string'
			&& data.stream_id !== current.activeStreamId) return;
		const previous = current.foregroundExecs.find((entry) => entry.exec_id === execId);
		// The terminal state is authoritative even if a stale running frame
		// arrives after cancellation, reconnect, or a delayed subscriber.
		if (previous?.running === false) return;
		const running = data.running !== false;
		const now = Date.now();
		const entry: ForegroundExec = {
			exec_id: execId,
			can_background: running && data.can_background === true,
			background_at: running ? handoffAt(data, now) : null,
			shell_id: typeof data.shell_id === 'string' ? data.shell_id : null,
			tool_call_id: typeof data.tool_call_id === 'string' ? data.tool_call_id : null,
			command: typeof data.command === 'string' ? data.command : '',
			description: typeof data.description === 'string' ? data.description : previous?.description ?? null,
			running,
			exit_code: typeof data.exit_code === 'number' ? data.exit_code : null,
			output: typeof data.output === 'string' ? data.output : '',
			finishedAtMs: running ? null : now,
		};
		const kept = current.foregroundExecs.filter(
			(e) =>
				e.exec_id !== execId
				&& !(e.finishedAtMs != null && now - e.finishedAtMs > FOREGROUND_EXEC_GRACE_MS),
		);
		const merged = [...kept, entry].slice(-FOREGROUND_EXEC_MAX);
		this.patchState(chatId, { foregroundExecs: merged });
	}

	/** Map a single ``sub_agent_event`` payload into the per-task accumulator. */
	private applySubAgentEvent(chatId: string, data: Record<string, unknown>): void {
		const current = this.getState(chatId);
		const subAgentTasks = applySubAgentEventToTasks(current.subAgentTasks, data);
		if (subAgentTasks !== current.subAgentTasks) {
			this.patchState(chatId, { subAgentTasks });
		}
	}

	private applyLlmRetryEvent(
		chatId: string,
		eventName: string,
		data: Record<string, unknown>,
	): boolean {
		const retryStatus = llmRetryStatusFromEvent(eventName, data);
		if (retryStatus !== undefined) {
			const current = this.getState(chatId);
			this.patchState(chatId, {
				...(current.chat && retryStatus?.switchingModel ? { chat: { ...current.chat,
					composer_preferences: { ...current.chat.composer_preferences, llm_id: retryStatus.switchingModel.to } } } : {}),
				llmRetryStatus: mergeLlmRetryStatus(this.getState(chatId).llmRetryStatus, retryStatus),
			});
			return true;
		}

		if (
			shouldClearLlmRetryStatus(eventName)
			&& !(eventName === 'status' && data.status === 'processing')
			&& this.getState(chatId).llmRetryStatus !== null
		) {
			this.patchState(chatId, { llmRetryStatus: null });
		}
		return false;
	}

	private applyAutoReviewEvent(chatId: string, data: Record<string, unknown>): void {
		if (typeof data.review_id !== 'string' || !data.review_id) return;
		const reviews = { ...this.getState(chatId).activeAutoReviews };
		if (data.phase === 'started') reviews[data.review_id] = String(data.tool_name || 'tool');
		else if (data.phase === 'finished') delete reviews[data.review_id];
		else return;
		this.patchState(chatId, { activeAutoReviews: reviews });
	}

	private applyRuntimeStatusEvent(
		chatId: string,
		eventName: string,
		data: Record<string, unknown>,
	): void {
		if (eventName !== 'status') return;
		if (data.status === 'model_switched') {
			this.patchState(chatId, { runtimeStatusMessage: null });
			return;
		}
		const message = data.message;
		if (typeof message !== 'string' || message.trim().length === 0) return;
		this.patchState(chatId, { runtimeStatusMessage: message });
	}

	private patchState(
		chatId: string,
		patch: Partial<ChatStreamState>,
		options: { recoverable?: boolean; endsTurn?: boolean } = {},
	): void {
		const current = this.states.get(chatId) ?? EMPTY_STREAM_STATE;
		if (patch.status === 'submitted' || patch.status === 'streaming' || patch.status === 'done') {
			this.dismissAdmissionError(chatId);
		}
		// Every end-of-turn path (done event, stream error, failed ack, rollback,
		// a stop via `endsTurn`) flows through here. A turn that ends can leave
		// tool calls and sub-agent tasks dangling in `started`/`running` — nothing
		// will ever finish them, so settle them once at this choke point instead
		// of in each caller. A `recoverable` error keeps the stream for
		// resumption and settles nothing.
		const endsTurn = patch.status === 'done' || patch.status === 'error' || options.endsTurn === true;
		if (!options.recoverable && (options.endsTurn === true
			|| (patch.activeStreamId && patch.activeStreamId !== current.activeStreamId))) {
			this.retireStream(chatId, current.activeStreamId);
		}
		if (endsTurn && !options.recoverable) {
			const builder = this.builders.get(chatId);
			if (builder?.settleDanglingToolCalls()) {
				patch = { ...patch, messages: builder.getMessages() };
			}
			const tasks = patch.subAgentTasks ?? current.subAgentTasks;
			const monitored = new Set((patch.taskMonitors ?? current.taskMonitors)
				.filter((monitor) => monitor.kind === 'subagent' && (monitor.listening || monitor.pending_event))
				.map((monitor) => monitor.task_id));
			const settledTasks = settleDanglingSubAgentTasks(tasks, Date.now(), monitored);
			if (settledTasks !== tasks) patch = { ...patch, subAgentTasks: settledTasks };
		}
		const clearsLiveRetry = patch.status === 'done'
			|| patch.status === 'error'
			|| patch.status === 'idle'
			|| patch.streamingMessageId === null;
		// `errorInfo` describes whatever `error` currently holds. Any patch that
		// replaces or clears `error` without supplying new info drops it, so a
		// stale code can never be localized against a newer message.
		const replacesError = 'error' in patch && patch.errorInfo === undefined;
		const clearsRuntimeStatus = clearsLiveRetry || patch.status === 'submitted';
		const next: ChatStreamState = {
			...current,
			...patch,
			...(clearsLiveRetry && patch.llmRetryStatus === undefined
				? { llmRetryStatus: null }
				: {}),
			...(clearsRuntimeStatus && patch.runtimeStatusMessage === undefined
				? { runtimeStatusMessage: null }
				: {}),
			...(clearsRuntimeStatus && patch.activeAutoReviews === undefined ? { activeAutoReviews: {} } : {}),
			...(replacesError ? { errorInfo: null } : {}),
		};
		this.states.set(chatId, next);
		this.options.onStateChange?.(chatId, next);
		this.notify(chatId);
	}

	private notify(chatId: string): void {
		const listeners = this.chatListeners.get(chatId);
		if (listeners) for (const cb of listeners) cb();
		for (const cb of this.globalListeners) cb();
	}

	private notifyAll(): void {
		for (const [, listeners] of this.chatListeners) {
			for (const cb of listeners) cb();
		}
		for (const cb of this.globalListeners) cb();
	}
}

function admissionSnapshotKey(snapshot: StreamSnapshotPayload): string {
	return JSON.stringify([snapshot.stream_id ?? null, snapshot.submission_id ?? null, snapshot.seq ?? null, snapshot.error ?? null]);
}
