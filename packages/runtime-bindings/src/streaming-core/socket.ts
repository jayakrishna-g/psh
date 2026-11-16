/**
 * Socket.IO client adapter for Zod chat communication.
 *
 * Provides a `ChatSocket` class that wraps socket.io-client with:
 * - Typed events matching the server-side ws_protocol.py
 * - Room-based chat multiplexing (join/leave chat rooms)
 * - Per-chat event handlers for concurrent chat support
 * - Auto-reconnect and heartbeat (built into Socket.IO)
 *
 * Used by all three clients: web frontend, CLI, and VSCode extension.
 */

import { io, type ManagerOptions, type Socket, type SocketOptions } from 'socket.io-client';
import type {
	JoinChatAck,
	McpAppInfo,
	PromptAck,
	ResumeStreamAck,
	RuntimeEventMetadata,
	StreamResumeCursor,
	StreamMeta,
	StreamSnapshotPayload,
	SteerQueuedPromptResult,
	Todo,
	TaskMonitor,
	ComposerPreferences,
} from '../core/types.js';
import type { ApprovalDecisionWire, QuestionDecisionWire } from '../chat/approval.js';
import { runtimeClientIdentity } from '../core/client-identity.js';
import { runtimeSocketAuth } from '../core/runtime-auth.js';
import { ACK_TIMEOUT_MS, emitAcked, JoinCoordinator, type TimeoutAckSocket } from './socket-acks.js';
import type { ScratchType } from '../scratchpad/contracts.js';

type ScratchRefSelectionWire = { scratch_type: ScratchType; ref_id: string };

export type WorkspaceFilesChangedPayload = {
	/** Metadata outside the workspace, such as linked-worktree refs. No absolute paths. */
	git?: 'index' | 'all';
	workspace_id: string;
	paths: string[];
	resync: boolean;
};

export type KillBackgroundTaskAck = {
	status?: string;
	killed?: boolean;
};

export type BackgroundForegroundTaskAck = {
	status?: string;
	backgrounded?: boolean;
};

export type { ApprovalDecisionWire, QuestionDecisionWire } from '../chat/approval.js';

export type WorkspaceConfigChangedPayload = {
	workspace_id?: string;
	tools?: Array<Record<string, unknown>>;
};

/** A chat's title, as the runtime generated it from the chat's first prompt. */
export type ChatTitleUpdatedPayload = {
	workspace_id: string;
	chat_id: string;
	title: string;
};

export type ChatPreferencesUpdatedPayload = {
	workspace_id: string;
	chat_id: string;
	composer_preferences: ComposerPreferences;
};

/** Task identity + configuration carried by every scheduler notification. */
export type SchedulerTaskFactPayload = {
	workspace_id?: string;
	task_id?: string;
	task_title?: string;
	/** Legacy delivery mode; nothing reads it now. */
	delivery?: 'notify' | 'silent';
	/** Gates the native desktop notification, chosen independently. */
	notify_desktop?: boolean;
	/** Human summary of the schedule, e.g. "Weekdays at 09:00". */
	schedule_summary?: string;
	workspace_label?: string | null;
	model?: string | null;
	next_run_at?: string | null;
};

export type SchedulerRunCompletedPayload = SchedulerTaskFactPayload & {
	chat_id?: string | null;
	/** `interrupted`: the run started but the host suspended mid-flight —
	 *  reported, but not a failure of the task. */
	outcome?: 'success' | 'error' | 'interrupted';
	error?: string | null;
	task_status?: string;
	duration_seconds?: number | null;
	/** The task was paused automatically after repeated failures. */
	auto_paused?: boolean;
};

export type SchedulerRunInputRequiredPayload = SchedulerTaskFactPayload & {
	chat_id?: string;
};

/**
 * Task lifecycle outside a run: scheduled / started / cancelled. These render
 * identically on the client, so they share one channel with a `kind`
 * discriminator rather than three near-identical events.
 */
export type SchedulerTaskEventPayload = SchedulerTaskFactPayload & {
	kind?: 'scheduled' | 'started' | 'cancelled';
	reason?: 'created' | 'updated' | 'resumed' | 'deleted' | 'paused';
	chat_id?: string | null;
	run_id?: string;
	error?: string | null;
};

// ---------------------------------------------------------------------------
// Server → Client event types
// ---------------------------------------------------------------------------

/** One metric sample from a runtime scheduler run (`zod.scheduler.job`, …). */
export type SchedulerMetricPayload = {
	kind: 'counter' | 'histogram';
	name: string;
	value: number;
	/** Always `job_id` and `status`; never job data or error text. */
	tags: Record<string, string>;
};

// ---------------------------------------------------------------------------
// Server → Client event types
// ---------------------------------------------------------------------------

export interface ServerEvents {
	auto_review: (data: { review_id: string; tool_name?: string; phase: 'started' | 'finished' } & StreamMeta) => void;
	model_request_reset: (data: { content: string; content_parts: Record<string, unknown>[] } & StreamMeta) => void;
	prompt_committed: (data: { user_message_id: string; submission_id: string; runtime_event?: RuntimeEventMetadata } & StreamMeta) => void;
	status: (data: {
		status?: string;
		message?: string;
		retry_attempt?: number;
		max_retries?: number;
		wait_seconds?: number;
	} & StreamMeta) => void;
	text_delta: (data: { text?: string } & StreamMeta) => void;
	reasoning_delta: (data: { text?: string } & StreamMeta) => void;
	tool_call: (data: { call_id?: string; name?: string; arguments?: string } & StreamMeta) => void;
	tool_call_args_delta: (
		data: { call_id?: string; name?: string; arguments?: string } & StreamMeta,
	) => void;
	tool_result: (
		data: { call_id?: string; name?: string; output?: unknown; mcp_app?: McpAppInfo } & StreamMeta,
	) => void;
	tool_error: (data: { call_id?: string; name?: string; error?: string } & StreamMeta) => void;
	elicitation_request: (
		data: {
			elicitation_id: string;
			server_alias: string;
			mode: 'form' | 'url';
			message: string;
			requested_schema?: Record<string, unknown>;
			url?: string;
		} & StreamMeta,
	) => void;
	approval_request: (
		data: {
			request_id: string;
			tool_calls: Array<{
				tool_call_id: string;
				tool_name: string;
				args?: Record<string, unknown> | string | null;
				reason?: string | null;
			}>;
		} & StreamMeta,
	) => void;
	usage: (
		data: {
			input_tokens?: number;
			output_tokens?: number;
			total_tokens?: number;
			cache_read_tokens?: number;
			cache_write_tokens?: number;
		} & StreamMeta,
	) => void;
	context_usage: (
		data: {
			context_tokens_estimate?: number;
			context_window?: number;
			context_fraction?: number;
			compact_threshold?: number;
			will_compact?: boolean;
			source?: string;
			llm_id?: string | null;
			harness_mode?: string | null;
		} & StreamMeta,
	) => void;
	background_tasks: (
		data: {
			monitors?: TaskMonitor[];
            subagent_tasks?: import("../core/types.js").SubAgentTaskSnapshot[];
            task_elicitations?: Record<string, unknown>[];
			tasks: Array<{
				shell_id: string;
				command: string;
				running: boolean;
				exit_code: number | null;
				started_at: number | null;
				ended_at?: number | null;
				output: string;
				output_revision: number;
			}>;
		} & StreamMeta,
	) => void;
	/** Live output of a foreground `execute` command, pushed from the runtime
	 * while the command runs (throttled to a few events per second). Entries
	 * are keyed by `exec_id`; `running: false` marks the terminal event.
	 * `tool_call_id` (when present) lets a client attach the stream to the
	 * matching tool-call card. */
	execute_output: (
		data: {
			exec_id: string;
			can_background?: boolean;
			/** Epoch seconds at which a still-running command continues in the
			 * background on its own. Absent for foreground-only calls. */
			background_at?: number | null;
			/** Seconds until that handoff when the frame was built; preferred
			 * over background_at, which is the Runtime host's clock. */
			background_in?: number | null;
			shell_id?: string | null;
			/** Tool-call id of the execute-like call this output belongs to;
			 * lets the transcript attach live output to the right tool card. */
			tool_call_id?: string | null;
			command: string;
			description?: string | null;
			running: boolean;
			exit_code: number | null;
			output: string;
		} & StreamMeta,
	) => void;
	committed_message: (
		data: {
			mode?: string;
			message?: Record<string, unknown> | null;
			user_message?: Record<string, unknown> | null;
		} & StreamMeta,
	) => void;
	plan_saved: (
		data: {
			workspace_id: string;
			plan_slug: string;
			plan_name: string;
			content: string;
			is_active: boolean;
		} & StreamMeta,
	) => void;
	todo_state: (
		data: {
			todos: Todo[];
		} & StreamMeta,
	) => void;
	sub_agent_event: (
		data: {
			task_id: string;
			parent_tool_call_id?: string | null;
			depth?: number;
			kind:
				| 'task_started'
				| 'task_completed'
				| 'task_error'
				| 'task_aborted'
				| 'task_status'
				| 'request_started'
				| 'request_rollback'
				| 'text_delta'
				| 'thinking_delta'
				| 'tool_call_start'
				| 'tool_call_args_delta'
				| 'tool_result';
			description?: string | null;
			subagent_type?: string | null;
			output?: string | null;
			error?: string | null;
			text?: string | null;
			tool_call_id?: string | null;
			tool_name?: string | null;
			args?: string | null;
			result?: string | null;
			is_error?: boolean | null;
			status?: 'running' | 'waiting_for_connection' | 'retrying' | 'compacting' | 'awaiting_parent' | null;
			message?: string | null;
			retry_attempt?: number | null;
			max_retries?: number | null;
		} & StreamMeta,
	) => void;
	compaction: (
		data: {
			summary?: string;
			tokens_summarized?: number;
			segment_seq?: number;
			context_tokens_estimate?: number;
			context_window?: number;
		} & StreamMeta,
	) => void;
	compaction_started: (
		data: {
			compaction_id?: string;
			reason?: string;
			message?: string;
			context_tokens_estimate?: number;
			context_window?: number;
		} & StreamMeta,
	) => void;
	compaction_finished: (
		data: {
			compaction_id?: string;
			reason?: string;
			status?: string;
			message?: string;
			segment_seq?: number;
			context_tokens_estimate?: number;
			context_window?: number;
		} & StreamMeta,
	) => void;
	done: (data: Record<string, unknown> & StreamMeta) => void;
	error: (data: { error?: string; code?: string } & StreamMeta) => void;
	'mcp.error': (data: { workspace_id?: string; server?: string; error?: string }) => void;
	workspace_files_changed: (data: WorkspaceFilesChangedPayload) => void;
	workspace_config_changed: (data: WorkspaceConfigChangedPayload) => void;
	scheduler_run_completed: (data: SchedulerRunCompletedPayload) => void;
	scheduler_run_input_required: (data: SchedulerRunInputRequiredPayload) => void;
	scheduler_task_event: (data: SchedulerTaskEventPayload) => void;
	scheduler_metric: (data: SchedulerMetricPayload) => void;
	chat_title_updated: (data: ChatTitleUpdatedPayload) => void;
	chat_preferences_updated: (data: ChatPreferencesUpdatedPayload) => void;
	stream_snapshot: (data: StreamSnapshotPayload) => void;
	prompt_queue_updated: (data: { queued_prompts: import('../core/types.js').QueuedPrompt[]; held?: boolean } & StreamMeta) => void;
	steering_applied: (data: { message: import("../core/types.js").ChatMessageRecord } & StreamMeta) => void;
	// Goal mode's notices between rounds. `message` is the transcript row each
	// one persisted as, so the live view and a reload show the same divider.
	goal_verdict: (data: { message?: import("../core/types.js").ChatMessageRecord } & Record<string, unknown> & StreamMeta) => void;
	goal_deferred: (data: { message?: import("../core/types.js").ChatMessageRecord } & Record<string, unknown> & StreamMeta) => void;
	goal_retry: (data: { message?: import("../core/types.js").ChatMessageRecord } & Record<string, unknown> & StreamMeta) => void;
	goal_failed: (data: { message?: import("../core/types.js").ChatMessageRecord } & Record<string, unknown> & StreamMeta) => void;
	steering_queue_updated: (data: { steering_prompts: import("../core/types.js").SteeringPrompt[] } & StreamMeta) => void;
	prompt_started: (data: { queue_item: import('../core/types.js').QueuedPrompt } & StreamMeta) => void;
}

// Client → Server event types
export interface ClientEvents {
	steer_queued_prompt: (
		data: { chat_id: string; queue_id: string },
		ack?: (response: { steered?: boolean; error?: string }) => void,
	) => void;
    stop_task: (data: { chat_id: string; task_id: string }, ack?: (response: { stopped: boolean }) => void) => void;

	cancel_task_monitor: (
		data: { chat_id: string; task_id: string },
		ack?: (response: { cancelled: boolean }) => void,
	) => void;
	watch_workspace_files: (data: { workspace_id: string }) => void;
	unwatch_workspace_files: (data: { workspace_id: string }) => void;
	join_chat: (
		data: { chat_id: string } | ({ chat_id: string; accept_replay: true } & StreamResumeCursor),
		ack?: (response: JoinChatAck) => void,
	) => void;
	leave_chat: (data: { chat_id: string }) => void;
	sync_background_tasks: (data: { chat_id: string }) => void;
	kill_background_task: (
		data: { chat_id: string; shell_id: string },
		ack?: (response: KillBackgroundTaskAck) => void,
	) => void;
	background_foreground_task: (
		data: { chat_id: string; exec_id: string },
		ack?: (response: BackgroundForegroundTaskAck) => void,
	) => void;
	prompt: (
		data: {
			chat_id: string;
			submission_id?: string;
			prompt: string;
			enqueue?: boolean;
			mode?: string;
			parent_message_id?: string | null;
			service?: string | null;
			harness_mode?: string | null;
			llm_id?: string | null;
			extra_tool_server_ids?: string[];
			image_urls?: string[];
			scratch_draft_id?: string;
			scratch_refs?: ScratchRefSelectionWire[];
		},
		ack?: (response: PromptAck) => void,
	) => void;
	elicitation_response: (data: {
		elicitation_id: string;
		action: 'accept' | 'decline' | 'cancel';
		content?: Record<string, unknown>;
	}) => void;
	approval_response: (data: {
		request_id: string;
		decisions: Record<string, ApprovalDecisionWire>;
		answers: Record<string, QuestionDecisionWire>;
	}) => void;
	cancel: (data: { chat_id: string }) => void;
	remove_queued_prompt: (
		data: { chat_id: string; queue_id: string },
		ack?: (response: { removed: boolean }) => void,
	) => void;
	resume_prompt_queue: (
		data: { chat_id: string },
		ack?: (response: { started: boolean }) => void,
	) => void;
	resume_stream: (
		data: { chat_id: string; stream_id: string; last_seq?: number | null; accept_replay?: boolean },
		ack?: (response: ResumeStreamAck) => void,
	) => void;
}

// All server event names for routing
const SERVER_EVENT_NAMES: (keyof ServerEvents)[] = [
	'model_request_reset',
	'prompt_committed',
	'status',
	'text_delta',
	'reasoning_delta',
	'tool_call',
	'tool_call_args_delta',
	'tool_result',
	'tool_error',
	'elicitation_request',
	'approval_request',
	'usage',
	'context_usage',
	'background_tasks',
	'execute_output',
	'committed_message',
	'plan_saved',
	'todo_state',
	'auto_review',
	'sub_agent_event',
	'compaction_started',
	'compaction',
	'compaction_finished',
	'done',
	'error',
	'stream_snapshot',
	'prompt_queue_updated',
	'prompt_started',
	'steering_applied',
	'steering_queue_updated',
	'goal_verdict',
	'goal_deferred',
	'goal_retry',
	'goal_failed',
];

// ---------------------------------------------------------------------------
// ChatSocket options
// ---------------------------------------------------------------------------

export type ChatSocketOptions = {
	/** Server URL (e.g., "http://127.0.0.1:8080" or window.location.origin) */
	url: string;
	/** Auth payload sent during handshake (e.g., { token: "..." }) */
	auth?: Record<string, string>;
	/** Called when connection is established. */
	onConnect?: () => void;
	/** Called when connection is lost. */
	onDisconnect?: (reason: string) => void;
	/** Called after the namespace reconnects; attempt is 0 for an explicit reconnect. */
	onReconnect?: (attempt: number) => void;
	/** Called on connection errors. `terminal` means Socket.IO will not retry automatically. */
	onError?: (error: Error & { code?: string; data?: unknown; terminal?: boolean }) => void;
	/** Called when the runtime is about to restart (e.g., after an update). */
	onRuntimeRestarting?: () => void;
	/** Called for workspace-level MCP server failures. */
	onMcpError?: (data: { workspace_id?: string; server?: string; error?: string }) => void;
	/** Called when a watched workspace needs its filesystem listings refreshed. */
	onWorkspaceFilesChanged?: (data: WorkspaceFilesChangedPayload) => void;
	/** Called when workspace-level runtime config changes, such as skills or MCP config. */
	onWorkspaceConfigChanged?: (data: WorkspaceConfigChangedPayload) => void;
	/** Called when a scheduled task run reaches a terminal outcome. */
	onSchedulerRunCompleted?: (data: SchedulerRunCompletedPayload) => void;
	/** Called when a scheduled run's turn suspends waiting for user input. */
	onSchedulerRunInputRequired?: (data: SchedulerRunInputRequiredPayload) => void;
	onSchedulerTaskEvent?: (data: SchedulerTaskEventPayload) => void;
	/** Called for each metric sample from a runtime scheduler job run. */
	onSchedulerMetric?: (data: SchedulerMetricPayload) => void;
	/** Called after the runtime names a chat from its first prompt. */
	onChatTitleUpdated?: (data: ChatTitleUpdatedPayload) => void;
	/** Canonical settings changed outside this client, such as from another client. */
	onChatPreferencesUpdated?: (data: ChatPreferencesUpdatedPayload) => void;
	/** Where this client stands in a chat's active stream, sent with every (re)join. */
	resumeCursor?: (chatId: string) => StreamResumeCursor | null;
	/** @internal Test seam: replaces the `io()` factory used to create the socket. */
	socketFactory?: (
		url: string,
		opts: Partial<ManagerOptions & SocketOptions>,
	) => Socket<ServerEvents, ClientEvents>;
};

export type PromptOptions = {
	enqueue?: boolean;
	submission_id?: string;
	mode?: string;
	service?: string | null;
	parent_message_id?: string | null;
	harness_mode?: string | null;
	llm_id?: string | null;
	extra_tool_server_ids?: string[];
	image_urls?: string[];
	scratch_draft_id?: string;
	scratch_refs?: ScratchRefSelectionWire[];
};

// Handler for per-chat events: receives (eventName, data)
export type ChatEventHandler = (eventName: string, data: Record<string, unknown>) => void;

// ---------------------------------------------------------------------------
// ChatSocket
// ---------------------------------------------------------------------------

export class ChatSocket {
	private socket: Socket<ServerEvents, ClientEvents>;
	private readonly runtimeUrl: string;
	// Per-chat wildcard handlers: chatId → Set<handler>
	private chatHandlers = new Map<string, Set<ChatEventHandler>>();
	// Track joined rooms for re-join on reconnect
	private joinedRooms = new Set<string>();
	private watchedWorkspaces = new Set<string>();
	// A join belongs to the desired room, not to one transient Socket.IO
	// connection: pending joins survive a reconnect and are re-emitted on the
	// next connection. Results are never cached — see JoinCoordinator.
	private readonly joins: JoinCoordinator<JoinChatAck>;
	// Multiple rooms can lose their acknowledgements together. One reconnect
	// attempt is enough to recover all of them.
	private reconnectRequested = false;
	private hasConnected = false;
	private reconnectAttempt = 0;

	constructor(options: ChatSocketOptions) {
		this.runtimeUrl = options.url;
		const identity = runtimeClientIdentity();
		this.socket = (options.socketFactory ?? io)(options.url, {
			auth: this.authPayload(options.auth, identity),
			reconnection: true,
			reconnectionDelay: 1000,
			reconnectionDelayMax: 30000,
			reconnectionAttempts: Infinity,
			transports: ['websocket'],
		});

		this.joins = new JoinCoordinator<JoinChatAck>({
			emitJoin: (chatId, callback) => {
				const ackSocket: TimeoutAckSocket = this.socket;
				// A rejoin at a known seq lets the runtime skip both full snapshots
				// when it can replay the missed events to the following resume_stream.
				const cursor = options.resumeCursor?.(chatId);
				const payload = cursor
					? { chat_id: chatId, stream_id: cursor.stream_id, last_seq: cursor.last_seq, accept_replay: true as const }
					: { chat_id: chatId };
				ackSocket.timeout(ACK_TIMEOUT_MS).emit('join_chat', payload, callback);
			},
			isConnected: () => this.socket.connected,
			isDesired: (chatId) => this.joinedRooms.has(chatId),
			requestReconnect: () => this.requestReconnect(),
			fallbackAck: () => ({ status: 'joined' }),
		});

		this.socket.on('connect', () => {
			const reconnected = this.hasConnected;
			this.hasConnected = true;
			this.handleConnect();
			options.onConnect?.();
			if (reconnected) options.onReconnect?.(this.reconnectAttempt);
			this.reconnectAttempt = 0;
		});

		this.socket.on('disconnect', (reason) => {
			options.onDisconnect?.(reason);
			if (reason === 'io server disconnect') {
				// Socket.IO intentionally stops retries after a server disconnect.
				// Reject waiters and release Thinking; a later explicit connection
				// can rejoin desired rooms without resubmitting accepted prompts.
				const error = Object.assign(new Error('Runtime disconnected this session. Reconnect to continue.'), {
					code: 'server_disconnect',
					terminal: true,
				});
				this.joins.closeAll(error.message);
				this.reconnectRequested = false;
				this.reconnectAttempt = 0;
				options.onError?.(error);
			}
		});

		this.socket.io.on('reconnect', (attempt) => {
			// Manager reconnect means Engine.IO is open, not that the namespace
			// handshake has completed. Recovery must wait for Socket's connect.
			this.reconnectAttempt = attempt;
		});

		this.socket.on('connect_error', (err) => {
			const data = (err as Error & { data?: unknown }).data;
			let structured: Error & { code?: string; data?: unknown; terminal?: boolean };
			if (data && typeof data === 'object') {
				const payload = data as { error?: string; code?: string; message?: string };
				structured = Object.assign(
					new Error(payload.message || payload.error || payload.code || err.message),
					{
						code: payload.error || payload.code,
						data,
						terminal: !this.socket.active,
					},
				);
			} else {
				structured = Object.assign(err, { terminal: !this.socket.active });
			}
			if (structured.terminal) {
				this.joins.closeAll(`joinChat failed: ${structured.message}`);
				// CONNECT_ERROR after CONNECT can leave socket.io-client reporting
				// connected=true even after it has destroyed its subscriptions.
				// Normalize that state so the next explicit connection can recover.
				if (this.socket.connected) this.socket.disconnect();
				this.reconnectRequested = false;
				this.reconnectAttempt = 0;
			}
			options.onError?.(structured);
		});

		// Listen for runtime-level notifications
		(this.socket as any).on('runtime_restarting', () => {
			options.onRuntimeRestarting?.();
		});
		(this.socket as any).on('mcp.error', (data: { workspace_id?: string; server?: string; error?: string }) => {
			options.onMcpError?.(data ?? {});
		});
		this.socket.on('workspace_files_changed', (data) => {
			if (this.watchedWorkspaces.has(data?.workspace_id)) options.onWorkspaceFilesChanged?.(data);
		});
		this.socket.on('workspace_config_changed', (data) => {
			options.onWorkspaceConfigChanged?.(data ?? {});
		});
		this.socket.on('scheduler_run_completed', (data) => {
			options.onSchedulerRunCompleted?.(data ?? {});
		});
		this.socket.on('scheduler_task_event', (data) => {
			options.onSchedulerTaskEvent?.(data ?? {});
		});
		this.socket.on('scheduler_run_input_required', (data) => {
			options.onSchedulerRunInputRequired?.(data ?? {});
		});
		this.socket.on('scheduler_metric', (data) => {
			if (data?.name) options.onSchedulerMetric?.(data);
		});
		this.socket.on('chat_title_updated', (data) => {
			options.onChatTitleUpdated?.(data);
		});
		this.socket.on('chat_preferences_updated', (data) => {
			options.onChatPreferencesUpdated?.(data);
		});

		// Route server events to the correct per-chat handlers.
		// Every event includes a `chat_id` field so we can dispatch
		// to the right handler even when joined to multiple rooms.
		for (const eventName of SERVER_EVENT_NAMES) {
			this.socket.on(eventName, ((data: Record<string, unknown>) => {
				const payload = data ?? {};
				const eventChatId = payload.chat_id as string | undefined;

				if (eventChatId) {
					// Dispatch only to handlers registered for this chat
					const handlers = this.chatHandlers.get(eventChatId);
					if (handlers) {
						for (const handler of [...handlers]) {
							handler(eventName, payload);
						}
					}
				} else {
					// Fallback: no chat_id in event — broadcast to all (legacy compat)
					for (const [, handlers] of this.chatHandlers) {
						for (const handler of [...handlers]) {
							handler(eventName, payload);
						}
					}
				}
			}) as any);
		}
	}

	private authPayload(
		auth: Record<string, string> | undefined,
		identity = runtimeClientIdentity(),
	): Record<string, string> {
		return {
			...runtimeSocketAuth(this.runtimeUrl),
			...auth,
			clientName: identity.name,
			clientVersion: identity.version,
			clientVariant: identity.variant,
		};
	}

	/** Refresh handshake credentials without replacing room or event state. */
	updateAuth(auth?: Record<string, string>): void {
		this.socket.auth = this.authPayload(auth);
	}

	private handleConnect(): void {
		this.reconnectRequested = false;
		this.joins.handleConnect(this.joinedRooms);
		for (const workspace_id of this.watchedWorkspaces) {
			this.socket.emit('watch_workspace_files', { workspace_id });
		}
	}

	private requestReconnect(): void {
		if (this.reconnectRequested) return;
		this.reconnectRequested = true;
		if (this.socket.connected) {
			// An acknowledgement can time out before Engine.IO's heartbeat detects
			// a VPN transition. Closing the stale transport lets the Manager's normal
			// reconnection loop establish a fresh namespace connection.
			this.socket.io.engine.close();
			return;
		}
		if (!this.socket.active) this.socket.connect();
	}

	/** Continue or restart Socket.IO reconnection using the latest credentials. */
	reconnect(auth?: Record<string, string>): void {
		this.updateAuth(auth);
		// active includes an in-flight namespace handshake. Calling connect()
		// again while Engine.IO is open sends a duplicate CONNECT, which the
		// Python server rejects and which can disable subsequent reconnects.
		if (!this.socket.connected && !this.socket.active) this.socket.connect();
	}

	/**
	 * Join a chat room. Call when opening a chat. Resolves with a fresh ack
	 * payload from the server; concurrent joins for the same chat share one
	 * request. The room stays desired even if this call rejects, so a
	 * reconnect re-enters it in the background.
	 */
	joinChat(chatId: string): Promise<JoinChatAck> {
		this.joinedRooms.add(chatId);
		return this.joins.request(chatId);
	}

	/** Desired subscriptions survive namespace reconnects, without another socket. */
	watchWorkspaceFiles(workspaceId: string): void {
		if (this.watchedWorkspaces.has(workspaceId)) return;
		this.watchedWorkspaces.add(workspaceId);
		if (this.socket.connected) this.socket.emit('watch_workspace_files', { workspace_id: workspaceId });
	}

	unwatchWorkspaceFiles(workspaceId: string): void {
		if (!this.watchedWorkspaces.delete(workspaceId)) return;
		// Never buffer an unwatch across a disconnect: the server has already
		// removed that socket's subscriptions, and connect restores desired ones.
		if (this.socket.connected) this.socket.emit('unwatch_workspace_files', { workspace_id: workspaceId });
	}

	/** Leave a chat room. Call when closing a chat. */
	leaveChat(chatId: string): void {
		this.joinedRooms.delete(chatId);
		this.joins.leave(chatId, 'Chat left before join completed');
		this.chatHandlers.delete(chatId);
		this.socket.emit('leave_chat', { chat_id: chatId });
	}

	/** Send a prompt to a specific chat room. Resolves with ack payload. */
	sendPrompt(chatId: string, prompt: string, opts?: PromptOptions): Promise<PromptAck> {
		return emitAcked<PromptAck>(
			this.socket,
			'prompt',
			{
				chat_id: chatId,
				submission_id: opts?.submission_id,
				prompt,
				enqueue: opts?.enqueue,
				mode: opts?.mode,
				service: opts?.service,
				parent_message_id: opts?.parent_message_id,
				harness_mode: opts?.harness_mode,
				llm_id: opts?.llm_id,
				extra_tool_server_ids: opts?.extra_tool_server_ids,
				image_urls: opts?.image_urls?.length ? opts.image_urls : undefined,
				scratch_draft_id: opts?.scratch_draft_id,
				scratch_refs: opts?.scratch_refs?.length ? opts.scratch_refs : undefined,
			},
			'sendPrompt',
		).then((ack) => ack ?? { accepted: true });
	}

	steerQueuedPrompt(chatId: string, queueId: string): Promise<SteerQueuedPromptResult> {
		return emitAcked<{ steered?: boolean; reason?: string; error?: string }>(this.socket,
			'steer_queued_prompt', { chat_id: chatId, queue_id: queueId }, 'steerQueuedPrompt')
			.then(ack => ({
				steered: ack?.steered === true,
				...(typeof ack?.reason === 'string' ? { reason: ack.reason } : {}),
				...(typeof ack?.error === 'string' ? { error: ack.error } : {}),
			}));
	}

	removeQueuedPrompt(chatId: string, queueId: string): Promise<boolean> {
		return emitAcked<{ removed?: boolean }>(
			this.socket,
			'remove_queued_prompt',
			{ chat_id: chatId, queue_id: queueId },
			'removeQueuedPrompt',
		).then((ack) => Boolean(ack?.removed));
	}

	resumePromptQueue(chatId: string): Promise<boolean> {
		return emitAcked<{ started?: boolean }>(
			this.socket,
			'resume_prompt_queue',
			{ chat_id: chatId },
			'resumePromptQueue',
		).then((ack) => Boolean(ack?.started));
	}

	/**
	 * Request resume of an in-flight stream after reconnection. With
	 * `acceptReplay` and a `lastSeq`, a runtime that still holds the missed
	 * events answers `replay` instead of a snapshot.
	 */
	resumeStream(
		chatId: string,
		streamId: string,
		lastSeq?: number | null,
		acceptReplay = false,
	): Promise<ResumeStreamAck> {
		return emitAcked<ResumeStreamAck>(
			this.socket,
			'resume_stream',
			{
				chat_id: chatId,
				stream_id: streamId,
				last_seq: lastSeq,
				...(acceptReplay && lastSeq != null ? { accept_replay: true } : {}),
			},
			'resumeStream',
		).then((ack) => ack ?? { status: 'no_active_stream' });
	}

	/** Respond to an elicitation request. */
	respondToElicitation(
		elicitationId: string,
		action: 'accept' | 'decline' | 'cancel',
		content?: Record<string, unknown>,
	): void {
		this.socket.emit('elicitation_response', {
			elicitation_id: elicitationId,
			action,
			content,
		});
	}

	/**
	 * Respond to a server-side `approval_request`.
	 *
	 * `decisions` is keyed by `tool_call_id`. Any tool call present in the
	 * original request that's missing from this map will be treated as
	 * denied by the runtime.
	 */
	respondToApproval(
		requestId: string,
		decisions: Record<string, ApprovalDecisionWire>,
		answers: Record<string, QuestionDecisionWire> = {},
	): void {
		this.socket.emit('approval_response', {
			request_id: requestId,
			decisions,
			answers,
		});
	}

	/** Cancel the current prompt in a chat. */
	cancel(chatId: string): void {
		this.socket.emit('cancel', { chat_id: chatId });
	}

	/**
	 * Ask the server to (re)send this chat's current background-task snapshot to
	 * us. The reply arrives as a `background_tasks` event, handled by the chat's
	 * ambient handler. Fire on chat open so a reopened/idle chat shows finished
	 * shells without waiting for the change-only poll.
	 */
	syncBackgroundTasks(chatId: string): void {
		if (!this.socket.connected) return;
		this.socket.emit('sync_background_tasks', { chat_id: chatId });
	}

	/** Transfer an eligible foreground command, acknowledging the completed handoff. */
	backgroundForeground(chatId: string, execId: string): Promise<boolean> {
		return emitAcked<BackgroundForegroundTaskAck>(
			this.socket,
			'background_foreground_task',
			{ chat_id: chatId, exec_id: execId },
			'backgroundForeground',
		).then((ack) => Boolean(ack?.backgrounded));
	}

    /** Stop the selected Runtime-owned task. */
    stopTask(chatId: string, taskId: string): Promise<boolean> {
        return emitAcked<{ stopped: boolean }>(this.socket, 'stop_task', { chat_id: chatId, task_id: taskId }, 'stopTask')
            .then(result => Boolean(result?.stopped));
    }

	/** Unsubscribe without stopping the task. */
	cancelTaskMonitor(chatId: string, taskId: string): Promise<boolean> {
		return emitAcked<{ cancelled: boolean }>(this.socket, 'cancel_task_monitor',
			{ chat_id: chatId, task_id: taskId }, 'cancelTaskMonitor')
			.then(ack => Boolean(ack?.cancelled));
	}

	/** Kill a background shell; the runtime broadcasts the final snapshot. */
	killBackgroundTask(chatId: string, shellId: string): Promise<boolean> {
		return emitAcked<KillBackgroundTaskAck>(
			this.socket,
			'kill_background_task',
			{ chat_id: chatId, shell_id: shellId },
			'killBackgroundTask',
		).then((ack) => Boolean(ack?.killed));
	}

	/**
	 * Register a handler for all events in a specific chat.
	 * Handler receives (eventName, data) for every server event.
	 */
	onChatEvent(chatId: string, handler: ChatEventHandler): void {
		let handlers = this.chatHandlers.get(chatId);
		if (!handlers) {
			handlers = new Set();
			this.chatHandlers.set(chatId, handlers);
		}
		handlers.add(handler);
	}

	/** Remove a per-chat event handler. */
	offChatEvent(chatId: string, handler: ChatEventHandler): void {
		const handlers = this.chatHandlers.get(chatId);
		if (handlers) {
			handlers.delete(handler);
			if (handlers.size === 0) {
				this.chatHandlers.delete(chatId);
			}
		}
	}

	/** Disconnect entirely. */
	close(): void {
		this.joinedRooms.clear();
		this.joins.closeAll('Socket closed before join completed');
		this.chatHandlers.clear();
		this.socket.disconnect();
	}

	/** Whether the socket is currently connected. */
	get connected(): boolean {
		return this.socket.connected;
	}

	/** Wait for Socket.IO's existing reconnect loop instead of replacing it. */
	waitUntilConnected(timeoutMs = 30_000, signal?: AbortSignal): Promise<void> {
		if (this.socket.connected) return Promise.resolve();
		return new Promise<void>((resolve, reject) => {
			const cleanup = () => {
				clearTimeout(timeout);
				this.socket.off('connect', handleConnect);
				signal?.removeEventListener('abort', handleAbort);
			};
			const timeout = setTimeout(() => {
				cleanup();
				reject(new Error('Socket reconnect timed out'));
			}, timeoutMs);
			const handleConnect = () => {
				cleanup();
				resolve();
			};
			const handleAbort = () => {
				cleanup();
				const reason = signal?.reason;
				reject(reason instanceof Error ? reason : new Error('Socket connection was superseded'));
			};
			if (signal?.aborted) {
				handleAbort();
				return;
			}
			signal?.addEventListener('abort', handleAbort, { once: true });
			this.socket.once('connect', handleConnect);
		});
	}

	/** The underlying Socket.IO socket ID. */
	get id(): string | undefined {
		return this.socket.id;
	}
}
