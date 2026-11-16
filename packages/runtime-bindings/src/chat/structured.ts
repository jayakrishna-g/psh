import type { ChatMessageRecord, McpAppInfo, RuntimeStreamEvent, StreamSnapshotPayload } from '../core/types.js';
import { prependHistoryMessages } from './history-window.js';
import {
	isScratchRefPart,
	scratchRefPartFromWire,
	type ScratchRefPart,
} from '../scratchpad/contracts.js';

export type ContentPart =
	| { type: 'text'; content: string }
	| { type: 'reasoning'; content: string }
	| {
			type: 'tool_call';
			id: string;
			name: string;
			args: string;
			/**
			 * `aborted` marks a call whose turn settled before a result arrived
			 * (user stop, crash, dropped socket) — nothing will ever complete it.
			 */
			state: 'started' | 'running' | 'completed' | 'error' | 'aborted';
			output?: string;
			isError?: boolean;
			mcpApp?: McpAppInfo;
			shellId?: string;
	  }
	| { type: 'tool_result'; id: string; name: string; output: string; isError?: boolean; mcpApp?: McpAppInfo; shellId?: string }
	| {
			type: 'elicitation';
			id: string;
			serverAlias: string;
			mode: 'form' | 'url';
			message: string;
			schema?: Record<string, unknown>;
			url?: string;
			state: 'pending' | 'accepted' | 'declined' | 'cancelled';
	  }
	| { type: 'image'; url: string; mediaType?: string; fileName?: string }
	| ScratchRefPart;

export type PlanMeta = {
	slug: string;
	name: string;
	isActive: boolean;
	/** The agent that wrote the plan; plans saved before this was kept have none. */
	harnessId?: string | null;
};

export type SubAgentToolCall = {
	toolCallId: string;
	name: string;
	args: string;
	result?: string;
	isError?: boolean;
	state: 'started' | 'completed' | 'error' | 'aborted';
};

export type SubAgentTask = {
	detached?: boolean;
	canStop?: boolean;
	/** The parent still waits for it in its task call; it moves to the
	 * background at `backgroundAt` (client clock), or sooner on request. */
	foreground?: { canBackground: boolean; backgroundAt: number | null };
	/** Moved to the background from its task call: the deadline, the user,
	 * or a question to the parent. The parent is notified when it ends. */
	handedOff?: boolean;
	totalTokens?: number;
	modelName?: string;
	taskId: string;
	parentToolCallId: string | null;
	depth: number;
	subagentType: string;
	description: string;
	status: 'running' | 'pending' | 'waiting_for_answer' | 'waiting_for_connection' | 'retrying' | 'compacting' | 'awaiting_parent' | 'completed' | 'error' | 'aborted';
	/** Transport retry progress, set only while `status` is `retrying`. */
	retryAttempt?: number;
	maxRetries?: number;
	requestTextLength?: number;
	requestThinkingLength?: number;
	text: string;
	thinking: string;
	toolCalls: SubAgentToolCall[];
	output?: string;
	error?: string;
	startedAt: number;
	completedAt?: number;
};

export type StructuredMessage = {
	id: string;
	role: 'user' | 'assistant' | 'system' | 'status' | 'plan';
	content: string;
	contentParts: ContentPart[];
	metadata?: Record<string, unknown>;
	messageId?: string;
	parentMessageId?: string;
	/** Prompt owning a joined turn; null until committed, absent for legacy rows. */
	turnUserMessageId?: string | null;
	variantCount?: number;
	variantPosition?: number;
	modelName?: string;
	createdAt?: string;
	plan?: PlanMeta;
	feedback?: { rating: 'up' | 'down' } | null;
	/**
	 * How this assistant message's turn ended, as the runtime records it:
	 * `user_stopped`, `interrupted` (the app stopped it), `error`, `length`,
	 * or the model's own reason (`stop`). Absent while the turn runs.
	 */
	finishReason?: string | null;
	/** Why the turn failed, when it did. */
	error?: string | null;
	/** How long a resumed turn spent stopped, left out of its work time. */
	pausedMs?: number;
	/**
	 * The hidden prompt of a resume still running: a stream joined for that
	 * prompt carries this message's work, so it replaces this message.
	 */
	continuedBy?: string;
};

// Module-level counter retained only as a fallback for free-function callers
// (recordToStructuredMessage / restoreStructuredMessages) that do not own a
// builder instance. Each `StructuredMessageBuilder` carries its own counter so
// concurrent chats never collide.
let globalIdCounter = 0;

function makeNextId(): (prefix: string) => string {
	let counter = 0;
	return (prefix: string): string => {
		counter += 1;
		return `${prefix}-${String(counter)}`;
	};
}

function nextGlobalId(prefix: string): string {
	globalIdCounter += 1;
	return `${prefix}-g${String(globalIdCounter)}`;
}

export function resetStructuredMessageIds(): void {
	globalIdCounter = 0;
}

function coerceShellId(raw: Record<string, unknown>): string | undefined {
	const value = raw.shellId ?? raw.shell_id;
	return typeof value === 'string' && value ? value : undefined;
}

function coerceMcpApp(raw: Record<string, unknown>): McpAppInfo | undefined {
	const value = raw.mcpApp ?? raw.mcp_app;
	if (value == null || typeof value !== 'object' || Array.isArray(value)) {
		return undefined;
	}
	const app = value as Record<string, unknown>;
	const resourceUri =
		typeof app.resourceUri === 'string'
			? app.resourceUri
			: typeof app.resource_uri === 'string'
				? app.resource_uri
				: undefined;
	if (!resourceUri) {
		return undefined;
	}
	const serverId =
		typeof app.serverId === 'string'
			? app.serverId
			: typeof app.server_id === 'string'
				? app.server_id
				: null;
	const csp = Array.isArray(app.csp) ? app.csp.filter((item): item is string => typeof item === 'string') : undefined;
	const permissions = Array.isArray(app.permissions)
		? app.permissions.filter((item): item is string => typeof item === 'string')
		: undefined;
	const mcpApp: McpAppInfo = { resourceUri, serverId };
	if (csp && csp.length > 0) {
		mcpApp.csp = csp;
	}
	if (permissions && permissions.length > 0) {
		mcpApp.permissions = permissions;
	}
	return mcpApp;
}

function extractContentPartsRaw(
	record: ChatMessageRecord,
	nextId: (prefix: string) => string,
): ContentPart[] {
	const parts: ContentPart[] = [];

	if (Array.isArray(record.content_parts) && record.content_parts.length > 0) {
		for (const raw of record.content_parts) {
			const partType = typeof raw.type === 'string' ? raw.type : '';
			if (partType === 'text' && typeof raw.text === 'string') {
				parts.push({ type: 'text', content: raw.text });
			} else if (partType === 'reasoning' && typeof raw.text === 'string') {
				parts.push({ type: 'reasoning', content: raw.text });
			} else if (partType === 'scratch_ref') {
				const scratchRef = isScratchRefPart(raw) ? raw : scratchRefPartFromWire(raw);
				if (scratchRef) parts.push(scratchRef);
			} else if (partType === 'tool_use' || partType === 'tool_call' || partType === 'tool-call') {
				const output =
					typeof raw.output === 'string'
						? raw.output
						: typeof raw.result === 'string'
							? raw.result
							: typeof raw.content === 'string'
								? raw.content
								: raw.output != null
									? JSON.stringify(raw.output)
									: raw.result != null
										? JSON.stringify(raw.result)
										: raw.content != null
											? JSON.stringify(raw.content)
											: undefined;
				parts.push({
					type: 'tool_call',
					id:
						typeof raw.id === 'string'
							? raw.id
							: typeof raw.toolCallId === 'string'
								? raw.toolCallId
								: typeof raw.call_id === 'string'
									? raw.call_id
									: nextId('tc'),
					name:
						typeof raw.name === 'string'
							? raw.name
							: typeof raw.toolName === 'string'
								? raw.toolName
								: 'tool',
					args:
						typeof raw.input === 'string'
							? raw.input
							: typeof raw.args === 'string'
								? raw.args
								: typeof raw.arguments === 'string'
									? raw.arguments
									: raw.input != null
										? JSON.stringify(raw.input)
										: raw.args != null
											? JSON.stringify(raw.args)
											: '',
					state: (typeof raw.state === 'string' ? raw.state : 'completed') as 'completed',
					output,
					isError: raw.is_error === true || raw.isError === true,
					mcpApp: coerceMcpApp(raw),
					shellId: coerceShellId(raw),
				});
			} else if (partType === 'tool_result' || partType === 'tool-result') {
				const output =
					typeof raw.content === 'string'
						? raw.content
						: typeof raw.result === 'string'
							? raw.result
							: typeof raw.output === 'string'
								? raw.output
								: raw.content != null
									? JSON.stringify(raw.content)
									: raw.result != null
										? JSON.stringify(raw.result)
										: '';
				parts.push({
					type: 'tool_result',
					id:
						typeof raw.tool_use_id === 'string'
							? raw.tool_use_id
							: typeof raw.toolCallId === 'string'
								? raw.toolCallId
								: typeof raw.call_id === 'string'
									? raw.call_id
									: nextId('tr'),
					name: typeof raw.name === 'string' ? raw.name : typeof raw.toolName === 'string' ? raw.toolName : 'tool',
					output,
					isError: raw.is_error === true || raw.isError === true,
					mcpApp: coerceMcpApp(raw),
					shellId: coerceShellId(raw),
				});
			} else if (partType === 'image') {
				if (typeof raw.url === 'string' && raw.url) {
					parts.push({
						type: 'image',
						url: raw.url,
						mediaType: typeof raw.media_type === 'string' ? raw.media_type : undefined,
						fileName: typeof raw.file_name === 'string' ? raw.file_name : undefined,
					});
				}
			}
		}
	}

	if (parts.length === 0 && record.content.trim().length > 0) {
		parts.push({ type: 'text', content: record.content });
	}

	return parts;
}

/**
 * Collapse hydrated `tool_result` parts into their matching `tool_call`
 * (mirrors live-stream behavior in `addToolResult`). Without this, stored
 * messages re-hydrate with separate result parts and the timeline renders
 * them as orphans.
 */
export function pairToolResults(parts: ContentPart[]): ContentPart[] {
	const out: ContentPart[] = [];
	const callIndex = new Map<string, number>();

	for (const part of parts) {
		if (part.type === 'tool_call') {
			callIndex.set(part.id, out.length);
			out.push(part);
			continue;
		}
		if (part.type === 'tool_result') {
			const idx = callIndex.get(part.id);
			if (idx != null) {
				const existing = out[idx];
				if (existing?.type === 'tool_call') {
					out[idx] = {
						...existing,
						state: 'completed',
						output: part.output,
						isError: part.isError,
						mcpApp: part.mcpApp ?? existing.mcpApp,
						shellId: part.shellId ?? existing.shellId,
					};
					continue;
				}
			}
			out.push(part);
			continue;
		}
		out.push(part);
	}

	return out;
}

/** A tool's output as display text: a structured result is JSON, not "[object Object]". */
function toolOutputText(output: unknown): string {
	if (output == null) return '';
	return typeof output === 'string' ? output : JSON.stringify(output);
}

/**
 * A stream snapshot's assistant parts as content parts. The runtime's
 * snapshot keeps each `tool_result` beside its `tool_call` (the call only
 * flips to completed), so they are paired here as live events and stored
 * records are. Unpaired, rejoining a running turn — reopening the chat, a
 * renderer reload, a reconnect — showed every finished call twice, and the
 * extra rows split its tool group so the calls never folded.
 */
export function snapshotAssistantParts(rawParts: ReadonlyArray<Record<string, unknown>>): ContentPart[] {
	const parts: ContentPart[] = [];
	for (const raw of rawParts) {
		const partType = raw.type as string;
		if (partType === 'text') {
			parts.push({ type: 'text', content: String(raw.content ?? '') });
		} else if (partType === 'reasoning') {
			parts.push({ type: 'reasoning', content: String(raw.content ?? '') });
		} else if (partType === 'tool_call') {
			parts.push({
				type: 'tool_call',
				id: String(raw.id ?? ''),
				name: String(raw.name ?? 'tool'),
				args: String(raw.args ?? ''),
				state: (raw.state as 'started' | 'running' | 'completed' | 'error' | 'aborted') ?? 'started',
				...(raw.output != null ? { output: toolOutputText(raw.output) } : {}),
				...(raw.isError != null ? { isError: Boolean(raw.isError) } : {}),
				mcpApp: coerceMcpApp(raw),
				shellId: coerceShellId(raw),
			});
		} else if (partType === 'tool_result') {
			parts.push({
				type: 'tool_result',
				id: String(raw.id ?? ''),
				name: String(raw.name ?? 'tool'),
				output: toolOutputText(raw.output),
				isError: Boolean(raw.isError),
				mcpApp: coerceMcpApp(raw),
				shellId: coerceShellId(raw),
			});
		} else if (partType === 'elicitation') {
			parts.push({
				type: 'elicitation',
				id: String(raw.id ?? ''),
				serverAlias: String(raw.serverAlias ?? ''),
				mode: (raw.mode as 'form' | 'url') ?? 'form',
				message: String(raw.message ?? ''),
				schema: raw.schema as Record<string, unknown> | undefined,
				url: raw.url as string | undefined,
				state: (raw.state as 'pending' | 'accepted' | 'declined' | 'cancelled') ?? 'pending',
			});
		}
	}
	return pairToolResults(parts);
}

function extractContentParts(record: ChatMessageRecord, nextId: (prefix: string) => string = nextGlobalId): ContentPart[] {
	return pairToolResults(extractContentPartsRaw(record, nextId));
}

export function recordToStructuredMessage(
	record: ChatMessageRecord,
	nextId: (prefix: string) => string = nextGlobalId,
): StructuredMessage {
	const role: StructuredMessage['role'] =
		record.role === 'user'
			? 'user'
			: record.role === 'assistant'
				? 'assistant'
				: record.role === 'system'
					? 'system'
					: record.role === 'plan'
						? 'plan'
						: 'status';

	const meta = (record.metadata ?? {}) as Record<string, unknown>;
	const isPlan = role === 'plan' && meta.kind === 'plan_saved';
	const planMeta: PlanMeta | undefined = isPlan
		? {
				slug: typeof meta.slug === 'string' ? (meta.slug as string) : '',
				name: typeof meta.name === 'string' ? (meta.name as string) : '',
				// ``is_active`` is stamped by the API layer
				// (``_resolve_pending_plan_slug`` in chats.py) by comparing
				// each plan_saved record's slug to the chat's current
				// ``meta.pending_plan_slug`` — the UI lifecycle flag, set
				// on write/edit and cleared on Accept. Falls back to
				// ``false`` for pre-upgrade payloads that predate the
				// flag (a fresh ``plan_saved`` event then corrects it).
				isActive: typeof meta.is_active === 'boolean' ? (meta.is_active as boolean) : false,
				harnessId: typeof meta.harness_id === 'string' ? (meta.harness_id as string) : null,
		  }
		: undefined;

	return {
		id: record.message_id,
		role,
		content: record.content,
		contentParts: isPlan
			? [{ type: 'text', content: record.content }]
			: extractContentParts(record, nextId),
		metadata: meta,
		messageId: record.message_id,
		parentMessageId: record.parent_message_id ?? undefined,
		variantCount: record.variant_count,
		variantPosition: record.variant_position ?? undefined,
		modelName: record.model_name ?? undefined,
		createdAt: record.created_at,
		...(record.finish_reason ? { finishReason: record.finish_reason } : {}),
		...(record.error ? { error: record.error } : {}),
		...(record.paused_ms ? { pausedMs: record.paused_ms } : {}),
		...(record.continued_by ? { continuedBy: record.continued_by } : {}),
		plan: planMeta,
		feedback: record.feedback ?? null,
	};
}

export function restoreStructuredMessages(records: ChatMessageRecord[]): StructuredMessage[] {
	const nextId = makeNextId();
	return records
		.filter((record) => {
			if (record.role === 'user') {
				return record.content.trim().length > 0
					|| (Array.isArray(record.content_parts) && record.content_parts.length > 0);
			}
			return (
				record.role === 'assistant' ||
				record.role === 'system' ||
				record.role === 'plan' || record.role === 'status'
			);
		})
		.map((record) => recordToStructuredMessage(record, nextId));
}

export class StructuredMessageBuilder {
	private messages: StructuredMessage[] = [];
	private currentAssistantId: string | null = null;
	private nextId = makeNextId();
	private compactionStatusIds = new Map<string, string>();

	reset(messages: StructuredMessage[] = []): void {
		this.messages = [...messages];
		this.compactionStatusIds.clear();
		const activeAssistant = [...this.messages]
			.reverse()
			.find((message) => message.role === 'assistant' && message.messageId == null);
		this.currentAssistantId = activeAssistant?.id ?? null;
	}

	/**
	 * Pre-bind the in-flight assistant message id so the next streaming
	 * events fill *this* slot rather than creating a fresh assistant. Used
	 * by `StreamManager.send()` to insert an empty assistant turn before
	 * the first delta arrives.
	 */
	setPendingAssistantId(id: string): StructuredMessage {
		const message: StructuredMessage = {
			id,
			role: 'assistant',
			content: '',
			contentParts: [],
		};
		this.currentAssistantId = id;
		this.messages = [...this.messages, message];
		return message;
	}

	/**
	 * Hydrate the builder from a server-side stream snapshot.
	 *
	 * Reconstructs the current assistant message from the snapshot's
	 * accumulated content and parts, so the client can resume rendering
	 * without replaying every prior delta.
	 */
	hydrateFromSnapshot(snapshot: StreamSnapshotPayload): void {
		const continued = snapshot.user_message_id
			? this.messages.find((message) => message.continuedBy === snapshot.user_message_id) : undefined;
		// Continue has a hidden prompt. Its visible response still belongs to
		// the original user turn; retain that relationship across snapshots.
		const turnUserMessageId = snapshot.prompt_committed === false ? null
			: snapshot.user_message_id ?? undefined;
		// Reset current assistant — we're replacing it with the snapshot.
		// The rebuilt message keeps the in-progress one's id, so a reconnect
		// updates the answer on screen instead of remounting and re-rendering it
		// whole (and keeps its open disclosures).
		const replacedId = this.messages.find((m) => m.id === this.currentAssistantId && m.messageId == null)?.id
			?? null;
		this.currentAssistantId = null;

		// Remove any in-progress (uncommitted) assistant message, and the
		// message a resumed turn continues: the snapshot carries its work.
		this.messages = this.messages.filter(
			(m) => m.role !== 'assistant' || (
				m.messageId != null
				&& !(snapshot.user_message_id && m.continuedBy === snapshot.user_message_id)
			),
		);

        for (const marker of snapshot.model_switches ?? []) this.addModelSwitch(marker);
		for (const compaction of snapshot.compactions ?? []) {
			this.addCompactionMessage({
				summary: typeof compaction.summary === 'string' ? compaction.summary : '',
				segment_seq: typeof compaction.segment_seq === 'number' ? compaction.segment_seq : undefined,
			});
		}

		// Rebuild the assistant message from the snapshot, results paired with
		// their calls.
		const parts = snapshotAssistantParts(snapshot.assistant_parts);

		// Add pending elicitation from snapshot if not already in parts. Elicitation
		// now rides the unified `pending_deferred` (kind === 'elicitation'); its
		// request fields live in `payload`.
		const pendingDeferred = snapshot.pending_deferred;
		if (pendingDeferred && pendingDeferred.kind === 'elicitation') {
			const elicit = (pendingDeferred.payload ?? {}) as Record<string, unknown>;
			const elicitId = elicit.elicitation_id as string;
			const alreadyHas = parts.some(
				(p) => p.type === 'elicitation' && p.id === elicitId,
			);
			if (!alreadyHas) {
				parts.push({
					type: 'elicitation',
					id: elicitId,
					serverAlias: String(elicit.server_alias ?? ''),
					mode: (elicit.mode as 'form' | 'url') ?? 'form',
					message: String(elicit.message ?? ''),
					schema: elicit.requested_schema as Record<string, unknown> | undefined,
					url: elicit.url as string | undefined,
					state: 'pending',
				});
			}
		}

		const assistantMessage: StructuredMessage = {
			id: replacedId ?? this.nextId('assistant'),
			role: 'assistant',
			content: snapshot.assistant_content,
			contentParts: pairToolResults(parts),
			...(turnUserMessageId !== undefined ? { turnUserMessageId } : {}),
			...(continued ? { continuedBy: continued.continuedBy } : {}),
		};
		this.currentAssistantId = assistantMessage.id;
		this.messages = [...this.messages, assistantMessage];

		// If snapshot indicates an error, mark the turn failed and add an error
		// status message.
		if (snapshot.error) {
			this.markTurnOutcome({ finishReason: 'error', error: snapshot.error });
			this.currentAssistantId = null;
			const errorMessage: StructuredMessage = {
				id: this.nextId('error'),
				role: 'status',
				content: snapshot.error,
				contentParts: [{ type: 'text', content: snapshot.error }],
				metadata: snapshot.error_code ? { errorCode: snapshot.error_code } : undefined,
			};
			this.messages = [...this.messages, errorMessage];
		}
	}

	getMessages(): StructuredMessage[] {
		return this.messages;
	}

	/** Earlier turns paged in above the transcript; live state is untouched. */
	prepend(older: readonly StructuredMessage[]): void {
		this.messages = prependHistoryMessages(older, this.messages);
	}

	addRuntimeActivity(id: string, event: { kind: string; event_id: string; summary: string }, queueId: string): void {
		if (this.messages.some(message => message.id === id
			|| (message.metadata?.runtime_event as { event_id?: string } | undefined)?.event_id === event.event_id)) return;
		this.messages = [...this.messages, {
			id, messageId: id, role: 'status', content: event.summary,
			contentParts: [{ type: 'text', content: event.summary }],
			metadata: { kind: 'runtime_event', runtime_event: event, queueId },
		}];
	}

	/**
	 * A goal-mode notice between rounds (a verdict, a retry, a deferral), as
	 * the transcript row it persisted as. It follows the reply it judged: the
	 * reply is over, so the next round's text starts a slot of its own. An
	 * empty slot already waiting for that text stays after the notice.
	 * Returns false when the row is already on screen.
	 */
	addGoalNotice(record: ChatMessageRecord): boolean {
		if (this.messages.some((message) => message.messageId === record.message_id)) return false;
		const notice = recordToStructuredMessage(record, this.nextId);
		const current = this.messages.find((message) => message.id === this.currentAssistantId);
		const waitingSlot = current && current.messageId == null && !current.content
			&& !(current.contentParts?.length);
		if (waitingSlot) {
			const index = this.messages.indexOf(current);
			this.messages = [...this.messages.slice(0, index), notice, ...this.messages.slice(index)];
		} else {
			this.messages = [...this.messages, notice];
			this.currentAssistantId = null;
		}
		return true;
	}

	addUserMessage(
		content: string,
		attachments?: ScratchRefPart[] | string[],
		identity?: { messageId?: string | null; queueId?: string | null; submissionId?: string | null },
	): StructuredMessage {
		const attachmentParts: ContentPart[] = (attachments ?? []).map((attachment) =>
			typeof attachment === 'string'
				? { type: 'image' as const, url: attachment }
				: attachment,
		);
		const message: StructuredMessage = {
			id: identity?.messageId ?? this.nextId('user'),
			role: 'user',
			content,
			contentParts: [{ type: 'text', content }, ...attachmentParts],
			messageId: identity?.messageId ?? undefined,
			metadata: identity?.queueId || identity?.submissionId ? {
				...(identity.queueId ? { queueId: identity.queueId } : {}),
				...(identity.submissionId ? { submission_id: identity.submissionId } : {}),
			} : undefined,
		};
		this.messages = [...this.messages, message];
		return message;
	}

	/**
	 * Attach the runtime's durable id to an optimistic user message as soon as
	 * prompt_committed arrives. The final committed_message event may never be
	 * emitted when the model fails, but regenerate/edit still need this id to
	 * address the persisted turn rather than the renderer-only `user-N` id.
	 */
	commitUserMessage(messageId: string, optimisticId?: string): StructuredMessage | null {
		if (!messageId) return null;
		let targetIndex = optimisticId
			? this.messages.findIndex((message) => (
				message.role === 'user' && message.id === optimisticId
			))
			: -1;
		if (targetIndex < 0) {
			for (let index = this.messages.length - 1; index >= 0; index -= 1) {
				const message = this.messages[index];
				if (message?.role === 'user' && !message.messageId) {
					targetIndex = index;
					break;
				}
			}
		}
		// A fresh join has no optimistic user row, but the resumed assistant
		// still needs its prompt identity before history catches up.
		this.messages = this.messages.map((message) => (
			message.id === this.currentAssistantId && (targetIndex >= 0 || message.turnUserMessageId === null)
				? { ...message, turnUserMessageId: messageId } : message
		));
		if (targetIndex < 0) {
			return this.messages.find((message) => (
				message.role === 'user' && message.messageId === messageId
			)) ?? null;
		}
		const current = this.messages[targetIndex];
		if (!current || current.role !== 'user') return null;
		const committed = { ...current, messageId };
		this.messages = this.messages.map((message, index) => (
			index === targetIndex ? committed : message
		));
		return committed;
	}

	/** Enrich a queued user bubble without changing its identity or live response. */
	setUserAttachments(id: string, attachments: ScratchRefPart[]): void {
		this.messages = this.messages.map((message) => message.id === id && message.role === 'user'
			? { ...message, contentParts: [
				...message.contentParts.filter(part => part.type !== 'scratch_ref'), ...attachments,
			] }
			: message);
	}

	applyEvent(event: RuntimeStreamEvent): StructuredMessage | null {
		if (event.type === 'model_request_reset') {
			const assistant = this.getOrCreateAssistant();
			const updated = {
				...assistant,
				content: event.content,
				contentParts: pairToolResults(structuredClone(event.content_parts).map(raw => {
					if (raw.type === 'tool_result') {
						return {
							...raw,
							output: typeof raw.output === 'string' ? raw.output : JSON.stringify(raw.output ?? ''),
							mcpApp: coerceMcpApp(raw),
							shellId: coerceShellId(raw),
						};
					}
					return raw;
				}) as ContentPart[]),
			};
			this.updateAssistant(updated);
			return updated;
		}

		if (event.type === 'status') {
            if (event.status === 'model_switched' && event.switch_id) return this.addModelSwitch(event);
			if (event.status === 'context_handed_over' && event.handoff) return this.addHandoff(event.handoff);
			return null;
		}

		if (event.type === 'text_delta' && typeof event.text === 'string') {
			return this.appendTextDelta(event.text);
		}

		if (event.type === 'reasoning_delta' && typeof event.text === 'string') {
			return this.appendReasoningDelta(event.text);
		}

		if (event.type === 'tool_call') {
			return this.addToolCall(
				event.call_id ?? this.nextId('tc'),
				event.name ?? 'tool',
				event.arguments ?? '',
			);
		}

		if (event.type === 'tool_call_args_delta') {
			return this.appendToolArgsDelta(event.call_id ?? this.nextId('tc'), event.arguments ?? '');
		}

		if (event.type === 'tool_result') {
			const mcpApp = 'mcp_app' in event ? event.mcp_app : undefined;
			return this.addToolResult(
				event.call_id ?? '',
				event.name ?? 'tool',
				event.output != null
					? typeof event.output === 'string'
						? event.output
						: JSON.stringify(event.output)
					: '',
				false,
				mcpApp,
				event.shell_id,
			);
		}

		if (event.type === 'elicitation_request') {
			return this.addElicitation(event);
		}

		if (event.type === 'tool_error') {
			return this.markToolError(event.call_id ?? '', event.name ?? 'tool', event.error ?? 'Tool execution failed.');
		}

		if (event.type === 'error') {
			// The turn's own message says it failed; the status message stays for
			// consumers that render errors as transcript rows.
			this.markTurnOutcome({ finishReason: 'error', error: event.error ?? 'Unknown runtime error.' });
			return this.addErrorMessage(event.error ?? 'Unknown runtime error.', event.code);
		}

		if (event.type === 'done') {
			return event.finish_reason ? this.markTurnOutcome({ finishReason: event.finish_reason }) : null;
		}

		if (event.type === 'compaction_started') {
			return this.addCompactionStatus(event);
		}

		if (event.type === 'compaction') {
			return this.addCompactionMessage(event);
		}

		if (event.type === 'compaction_finished') {
			return this.removeCompactionStatus(event);
		}

		if (event.type === 'steering_applied') {
			const record = event.message;
			if (this.messages.some(message => message.messageId === record.message_id)) return null;
			const message = recordToStructuredMessage(record);
			const index = this.messages.findIndex(m => m.id === this.currentAssistantId);
			const messages = [...this.messages];
			messages.splice(index < 0 ? messages.length : index, 0, message);
			this.messages = messages;
			return message;
		}

		if (event.type === 'committed_message') {
			this.handleCommittedMessage(event);
			return null;
		}

		if (event.type === 'plan_saved') {
			return this.addPlanState(event);
		}

		return null;
	}

	private compactionStatusKey(event: { compaction_id?: string; reason?: string }): string {
		return event.compaction_id ?? event.reason ?? 'active';
	}

	private addCompactionStatus(event: { compaction_id?: string; reason?: string; message?: string }): StructuredMessage {
		this.currentAssistantId = null;
		const key = this.compactionStatusKey(event);
		let id = this.compactionStatusIds.get(key);
		if (!id) {
			id = this.nextId('compaction-status');
			this.compactionStatusIds.set(key, id);
		}
		const content = event.message ?? 'Compacting context...';
		const message: StructuredMessage = {
			id,
			role: 'status',
			content,
			contentParts: [{ type: 'text', content }],
		};
		const existing = this.messages.findIndex((entry) => entry.id === id);
		if (existing >= 0) {
			this.messages = this.messages.map((entry) => (entry.id === id ? message : entry));
		} else {
			this.messages = [...this.messages, message];
		}
		return message;
	}

	private removeCompactionStatus(event: { compaction_id?: string; reason?: string; status?: string; message?: string }): StructuredMessage | null {
		const key = this.compactionStatusKey(event);
		if ((event.status === 'failed' || event.status === 'skipped') && event.message) {
			const message = this.addCompactionStatus(event);
			this.compactionStatusIds.delete(key);
			return message;
		}
		const id = this.compactionStatusIds.get(key);
		if (!id) return null;
		this.compactionStatusIds.delete(key);
		this.messages = this.messages.filter((message) => message.id !== id);
		return null;
	}

	/** What an external agent was handed, on its reply as the saved reply carries it. */
	private addHandoff(handoff: { messages: number; omitted: number; from: string[] }): StructuredMessage {
		const assistant = this.getOrCreateAssistant();
		const metadata = assistant.metadata ?? {};
		const execution = (metadata.execution ?? {}) as Record<string, unknown>;
		const updated = { ...assistant, metadata: { ...metadata, execution: { ...execution, handoff } } };
		this.updateAssistant(updated);
		return updated;
	}

    private addModelSwitch(event: { switch_id?: string; from_model?: string; to_model?: string; message?: string }): StructuredMessage {
        const id = event.switch_id!;
        const existing = this.messages.find(message => message.id === id || message.messageId === id);
        if (existing) return existing;
        const message: StructuredMessage = { id, messageId: id, role: 'status',
            content: event.message ?? `Switched model to ${event.to_model}`, contentParts: [],
            metadata: { kind: 'model_switch', from_model: event.from_model, to_model: event.to_model } };
        const index = this.messages.findIndex(item => item.id === this.currentAssistantId);
        if (index < 0) this.messages.push(message);
        else this.messages.splice(index, 0, message);
        return message;
    }

	private addCompactionMessage(event: { summary?: string; segment_seq?: number }): StructuredMessage {
		const id =
			typeof event.segment_seq === 'number'
				? `compaction-${event.segment_seq}`
				: this.nextId('compaction');
		const existing = this.messages.find((message) => message.id === id);
		if (existing) return existing;
		this.currentAssistantId = null;
		const content = `[compacted] ${event.summary ?? ''}`;
		const message: StructuredMessage = {
			id,
			messageId: id,
			role: 'system',
			content,
			contentParts: [{ type: 'text', content }],
			metadata: {
				kind: 'compaction',
				summary: event.summary ?? '',
				segment_seq: event.segment_seq,
				segment_is_active: true,
			},
		};
		this.messages = [...this.messages, message];
		return message;
	}

	private getOrCreateAssistant(): StructuredMessage {
		if (this.currentAssistantId) {
			const existing = this.messages.find((message) => message.id === this.currentAssistantId);
			if (existing) {
				return existing;
			}
		}

		const message: StructuredMessage = {
			id: this.nextId('assistant'),
			role: 'assistant',
			content: '',
			contentParts: [],
		};
		this.currentAssistantId = message.id;
		this.messages = [...this.messages, message];
		return message;
	}

	private updateAssistant(updated: StructuredMessage): void {
		this.messages = this.messages.map((message) => (message.id === updated.id ? updated : message));
	}

	private appendTextDelta(text: string): StructuredMessage {
		const assistant = this.getOrCreateAssistant();
		const parts = [...assistant.contentParts];
		const lastPart = parts[parts.length - 1];

		if (lastPart?.type === 'text') {
			parts[parts.length - 1] = { ...lastPart, content: lastPart.content + text };
		} else {
			parts.push({ type: 'text', content: text });
		}

		const updated: StructuredMessage = {
			...assistant,
			content: assistant.content + text,
			contentParts: parts,
		};
		this.updateAssistant(updated);
		return updated;
	}

	private appendReasoningDelta(text: string): StructuredMessage {
		const assistant = this.getOrCreateAssistant();
		const parts = [...assistant.contentParts];
		const lastPart = parts[parts.length - 1];

		if (lastPart?.type === 'reasoning') {
			parts[parts.length - 1] = { ...lastPart, content: lastPart.content + text };
		} else {
			parts.push({ type: 'reasoning', content: text });
		}

		const updated: StructuredMessage = {
			...assistant,
			contentParts: parts,
		};
		this.updateAssistant(updated);
		return updated;
	}

	private addToolCall(callId: string, name: string, args: string): StructuredMessage {
		const assistant = this.getOrCreateAssistant();
		const existingIndex = assistant.contentParts.findIndex(
			(part) => part.type === 'tool_call' && part.id === callId,
		);

		if (existingIndex >= 0) {
			const parts = [...assistant.contentParts];
			const existing = parts[existingIndex];
			if (existing?.type === 'tool_call') {
				parts[existingIndex] = {
					...existing,
					name,
					args,
					state: args ? 'running' : existing.state,
				};
			}
			const updatedExisting: StructuredMessage = { ...assistant, contentParts: parts };
			this.updateAssistant(updatedExisting);
			return updatedExisting;
		}

		const updated: StructuredMessage = {
			...assistant,
			contentParts: [
				...assistant.contentParts,
				{ type: 'tool_call', id: callId, name, args, state: 'started' },
			],
		};
		this.updateAssistant(updated);
		return updated;
	}

	private appendToolArgsDelta(callId: string, argsDelta: string): StructuredMessage {
		const assistant = this.getOrCreateAssistant();
		const parts = [...assistant.contentParts];
		const existingIndex = parts.findIndex((part) => part.type === 'tool_call' && part.id === callId);
		if (existingIndex < 0) {
			parts.push({
				type: 'tool_call',
				id: callId,
				name: 'tool',
				args: argsDelta,
				state: 'running',
			});
		} else {
			const existing = parts[existingIndex];
			if (existing?.type === 'tool_call') {
				parts[existingIndex] = {
					...existing,
					args: `${existing.args}${argsDelta}`,
					state: 'running',
				};
			}
		}
		const updated: StructuredMessage = { ...assistant, contentParts: parts };
		this.updateAssistant(updated);
		return updated;
	}

	private addToolResult(callId: string, name: string, output: string, isError: boolean, mcpApp?: McpAppInfo, shellId?: string): StructuredMessage {
		const assistant = this.getOrCreateAssistant();
		const existingIndex = assistant.contentParts.findIndex(
			(part) => part.type === 'tool_call' && part.id === callId,
		);

		let parts: ContentPart[];
		if (existingIndex >= 0) {
			// Merge result into the existing tool_call (web-client pattern)
			parts = assistant.contentParts.map((part) => {
				if (part.type === 'tool_call' && part.id === callId) {
					return { ...part, state: 'completed' as const, output, isError, mcpApp, shellId };
				}
				return part;
			});
		} else {
			// No matching tool_call found — fall back to a separate tool_result part
			parts = [
				...assistant.contentParts,
				{ type: 'tool_result' as const, id: callId, name, output, isError, mcpApp, shellId },
			];
		}
		const updated: StructuredMessage = { ...assistant, contentParts: parts };
		this.updateAssistant(updated);
		return updated;
	}

	private addElicitation(event: Extract<RuntimeStreamEvent, { type: 'elicitation_request' }>): StructuredMessage {
		const assistant = this.getOrCreateAssistant();
		const parts: ContentPart[] = [
			...assistant.contentParts,
			{
				type: 'elicitation',
				id: event.elicitation_id,
				serverAlias: event.server_alias,
				mode: event.mode,
				message: event.message,
				schema: event.requested_schema,
				url: event.url,
				state: 'pending',
			},
		];
		const updated: StructuredMessage = { ...assistant, contentParts: parts };
		this.updateAssistant(updated);
		return updated;
	}

	/**
	 * Update the state of a pending elicitation (after user responds).
	 * Called by the client after sending an elicitation_response.
	 */
	updateElicitationState(elicitationId: string, state: 'accepted' | 'declined' | 'cancelled'): void {
		for (const msg of this.messages) {
			const idx = msg.contentParts.findIndex(
				(p) => p.type === 'elicitation' && p.id === elicitationId,
			);
			if (idx >= 0) {
				const parts = [...msg.contentParts];
				const part = parts[idx];
				if (part?.type === 'elicitation') {
					parts[idx] = { ...part, state };
				}
				this.messages = this.messages.map((m) =>
					m.id === msg.id ? { ...m, contentParts: parts } : m,
				);
				return;
			}
		}
	}

	/**
	 * Settle every tool call still in flight. Called when a turn ends without
	 * delivering results (user stop, crash, dropped socket): nothing will ever
	 * complete these calls, so leaving them `started`/`running` makes every
	 * consumer render an in-flight treatment (shimmer, spinners, present-tense
	 * verbs) forever. The UI-facing counterpart of the runtime's
	 * `seal_dangling_tool_calls`, which does the same for the LLM history.
	 *
	 * `keep` names calls that are suspended rather than dead — e.g. the calls a
	 * restored approval card is still asking about — and are left untouched.
	 *
	 * Returns true when anything changed, so callers can re-publish messages.
	 */
	settleDanglingToolCalls(keep: ReadonlySet<string> = new Set()): boolean {
		type ToolCallPart = Extract<ContentPart, { type: 'tool_call' }>;
		const isDangling = (part: ContentPart): part is ToolCallPart => part.type === 'tool_call'
			&& (part.state === 'started' || part.state === 'running')
			&& !keep.has(part.id);
		let changed = false;
		const settled = this.messages.map((message) => {
			if (message.role !== 'assistant') return message;
			if (!message.contentParts.some(isDangling)) return message;
			changed = true;
			return {
				...message,
				contentParts: message.contentParts.map((part) =>
					isDangling(part) ? { ...part, state: 'aborted' as const } : part,
				),
			};
		});
		// Keep the array reference stable when nothing dangled — consumers use
		// reference equality to skip re-renders.
		if (changed) this.messages = settled;
		return changed;
	}

	private markToolError(callId: string, name: string, error: string): StructuredMessage {
		const assistant = this.getOrCreateAssistant();
		const existingIndex = assistant.contentParts.findIndex(
			(part) => part.type === 'tool_call' && part.id === callId,
		);

		let parts: ContentPart[];
		if (existingIndex >= 0) {
			// Merge error into the existing tool_call
			parts = assistant.contentParts.map((part) => {
				if (part.type === 'tool_call' && part.id === callId) {
					return { ...part, state: 'error' as const, output: error, isError: true };
				}
				return part;
			});
		} else {
			parts = [
				...assistant.contentParts,
				{ type: 'tool_result' as const, id: callId, name, output: error, isError: true },
			];
		}
		const updated: StructuredMessage = { ...assistant, contentParts: parts };
		this.updateAssistant(updated);
		return updated;
	}

	/**
	 * Resume a turn that ended early (`mode: 'continue'`): its assistant
	 * message, found by local or committed id, streams again in place, with no
	 * new user message. It loses its outcome and its committed id until the
	 * resumed turn commits it again. Returns its local id and the committed id
	 * it had (none when it was stopped live), or null when it isn't here.
	 */
	reopenAssistant(id: string): { id: string; messageId?: string } | null {
		const target = this.messages.find((message) => (
			message.role === 'assistant' && (message.id === id || message.messageId === id)
		));
		if (!target) return null;
		const {
			finishReason: _finishReason,
			error: _error,
			messageId,
			continuedBy: _continuedBy,
			...reopened
		} = target;
		this.messages = this.messages.map((message) => (message === target ? reopened : message));
		this.currentAssistantId = target.id;
		return { id: target.id, ...(messageId ? { messageId } : {}) };
	}

	/**
	 * The user stopped the turn. A cancelled stream no longer hears the
	 * runtime's closing `done`, which says so, so the stream manager records
	 * it here: the turn's assistant message is stopped as of `stoppedAt`,
	 * dated the way its saved record will be.
	 */
	stopTurn(stoppedAt: string = new Date().toISOString()): StructuredMessage | null {
		return this.markTurnOutcome({ finishReason: 'user_stopped', endedAt: stoppedAt });
	}

	/**
	 * Record how the current turn ended on its assistant message — the
	 * runtime's finish reason, plus the error for a failed turn — so the
	 * transcript can show a stopped or failed turn as such. `endedAt` dates
	 * a message that has no time yet (one still streaming).
	 */
	private markTurnOutcome(
		outcome: { finishReason: string; error?: string; endedAt?: string },
	): StructuredMessage | null {
		const id = this.currentAssistantId ?? this.lastTurnAssistantId();
		if (!id) return null;
		let marked: StructuredMessage | null = null;
		this.messages = this.messages.map((message) => {
			// A turn that already ended keeps how it ended: a Stop after its
			// answer was committed (say, while compaction ran) changes nothing.
			if (message.id !== id || message.finishReason) return message;
			marked = {
				...message,
				finishReason: outcome.finishReason,
				...(outcome.error ? { error: outcome.error } : {}),
				...(outcome.endedAt && !message.createdAt ? { createdAt: outcome.endedAt } : {}),
			};
			return marked;
		});
		return marked;
	}

	/** The assistant message after the last user message, if any. */
	private lastTurnAssistantId(): string | null {
		for (let index = this.messages.length - 1; index >= 0; index -= 1) {
			const message = this.messages[index];
			if (message.role === 'user') return null;
			if (message.role === 'assistant') return message.id;
		}
		return null;
	}

	private addErrorMessage(text: string, code?: string): StructuredMessage {
		this.currentAssistantId = null;
		const message: StructuredMessage = {
			id: this.nextId('error'),
			role: 'status',
			content: text,
			contentParts: [{ type: 'text', content: text }],
			metadata: code ? { errorCode: code } : undefined,
		};
		this.messages = [...this.messages, message];
		return message;
	}

	private addPlanState(
		event: Extract<RuntimeStreamEvent, { type: 'plan_saved' }>,
	): StructuredMessage {
		// plan_saved is review state, not a turn boundary. It is emitted while
		// write_plan/edit_plan is still running, before that tool's result, so
		// resetting currentAssistantId here would split one turn into multiple
		// assistant messages. Keep this hidden state record for the plan UI
		// while subsequent tool and text events continue the current turn.
		const existingIdx = this.messages.findIndex(
			(m) => m.role === 'plan' && m.plan?.slug === event.plan_slug,
		);
		const planState: StructuredMessage = {
			id: this.nextId('plan'),
			role: 'plan',
			content: event.content,
			contentParts: [{ type: 'text', content: event.content }],
			messageId: `plan_${event.plan_slug}`,
			plan: {
				slug: event.plan_slug,
				name: event.plan_name,
				isActive: event.is_active,
				harnessId: event.harness_id ?? null,
			},
		};
		if (existingIdx >= 0) {
			// Re-saving a plan with the same slug updates its state in place
			// (overwrite semantics matching PlanStore.write).
			this.messages = this.messages.map((m, i) =>
				i === existingIdx ? { ...planState, id: m.id } : m,
			);
		} else {
			this.messages = [...this.messages, planState];
		}
		return planState;
	}

	private handleCommittedMessage(event: Extract<RuntimeStreamEvent, { type: 'committed_message' }>): void {
		if (event.message) {
			const committed = recordToStructuredMessage(event.message, this.nextId);
			if (this.currentAssistantId) {
				this.messages = this.messages.map((message) =>
					message.id === this.currentAssistantId ? committed : message,
				);
			} else {
				this.messages = [...this.messages, committed];
			}
		}

		if (event.user_message) {
			const committedUser = recordToStructuredMessage(event.user_message, this.nextId);
			let replaced = false;
			this.messages = this.messages.map((message) => {
				if (
					!replaced
					&& message.role === committedUser.role
					&& message.messageId === committedUser.messageId
				) {
					replaced = true;
					return { ...committedUser, id: message.id };
				}
				if (!replaced && committedUser.role === 'user' && message.role === 'user' && !message.messageId) {
					replaced = true;
					return committedUser;
				}
				return message;
			});
		}

		this.currentAssistantId = null;
	}
}
export { getChatTasks, isActiveTask } from './tasks.js';
export type { ChatTask, ChatTaskStatus } from './tasks.js';
