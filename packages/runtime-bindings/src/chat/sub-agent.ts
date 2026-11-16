import type { SubAgentTask, SubAgentToolCall } from './structured.js';
import type { SubAgentTaskSnapshot, RuntimeStreamEvent } from '../core/types.js';

export type SubAgentEvent = Extract<RuntimeStreamEvent, { type: 'sub_agent_event' }>;
export type SubAgentTaskMap = Record<string, SubAgentTask>;

export type SubAgentEventKind =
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
	| 'tool_result'
	| 'foreground'
	| 'handed_off';

const SUB_AGENT_EVENT_KINDS = new Set<string>([
	'task_started',
	'task_completed',
	'task_error',
	'task_aborted',
	'task_status',
	'request_started',
	'request_rollback',
	'text_delta',
	'thinking_delta',
	'tool_call_start',
	'tool_call_args_delta',
	'tool_result',
	'foreground',
	'handed_off',
]);

function stringValue(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}

function nullableStringValue(value: unknown): string | null | undefined {
	return value === null || typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

const ACTIVE_STATUSES = new Set<string>(['running', 'waiting_for_connection', 'retrying', 'compacting', 'awaiting_parent']);

export function isTerminalSubAgentStatus(status: SubAgentTask['status']): boolean {
	return status === 'completed' || status === 'error' || status === 'aborted';
}

/** The tool that starts a subagent; chats from before the rename call it ``task``. */
export function isSubagentToolName(name: string): boolean {
	return name === 'subagent' || name === 'task';
}

const NO_RETRY = { retryAttempt: undefined, maxRetries: undefined } as const;

function sentenceText(value: string): string {
	return /[.!?]$/.test(value) ? value : `${value}.`;
}

export function applySubAgentEventToTasks(
	current: SubAgentTaskMap,
	event: SubAgentEvent | Record<string, unknown>,
	now = Date.now(),
): SubAgentTaskMap {
	const taskId = stringValue(event.task_id);
	if (!taskId) {
		return current;
	}
	const kind = stringValue(event.kind) as SubAgentEventKind | undefined;
	if (!kind || !SUB_AGENT_EVENT_KINDS.has(kind)) {
		return current;
	}

	const existing = current[taskId];
	const base: SubAgentTask = existing ?? {
		taskId,
		parentToolCallId: nullableStringValue(event.parent_tool_call_id) ?? null,
		depth: Number(event.depth ?? 1) || 1,
		subagentType: stringValue(event.subagent_type) ?? 'general-purpose',
		description: stringValue(event.description) ?? '',
		status: 'running',
		text: '',
		thinking: '',
		toolCalls: [],
		startedAt: now,
	};

	let next: SubAgentTask = base;

	switch (kind) {
		case 'task_started': {
			next = {
				...base,
				subagentType: stringValue(event.subagent_type) ?? base.subagentType,
				description: stringValue(event.description) ?? base.description,
				parentToolCallId: nullableStringValue(event.parent_tool_call_id) ?? base.parentToolCallId,
				status: 'running',
			};
			break;
		}
		case 'foreground': {
			const backgroundIn = numberValue(event.background_in);
			next = {
				...base,
				foreground: {
					canBackground: event.can_background === true,
					// Relative to this client's clock, so skew cannot shift it.
					backgroundAt: backgroundIn === undefined ? null : now + backgroundIn * 1000,
				},
			};
			break;
		}
		case 'handed_off': {
			next = { ...base, foreground: undefined, handedOff: true };
			break;
		}
		case 'task_completed': {
			next = {
				...base,
				...NO_RETRY,
				foreground: undefined,
				status: 'completed',
				output: stringValue(event.output) ?? base.output,
				completedAt: now,
			};
			break;
		}
		case 'task_error': {
			next = {
				...base,
				...NO_RETRY,
				foreground: undefined,
				status: 'error',
				error: stringValue(event.error) ?? base.error,
				completedAt: now,
			};
			break;
		}
		case 'task_aborted': {
			next = { ...base, ...NO_RETRY, foreground: undefined, status: 'aborted', completedAt: now };
			break;
		}
		case 'task_status': {
			const status = stringValue(event.status);
			if (status && ACTIVE_STATUSES.has(status)) {
				next = {
					...base,
					status: status as SubAgentTask['status'],
					retryAttempt: numberValue(event.retry_attempt),
					maxRetries: numberValue(event.max_retries),
				};
			}
			break;
		}
		case 'request_started': {
			next = { ...base, ...NO_RETRY, status: 'running', requestTextLength: base.text.length, requestThinkingLength: base.thinking.length };
			break;
		}
		case 'request_rollback': {
			next = { ...base, ...NO_RETRY, status: 'retrying', text: base.text.slice(0, base.requestTextLength ?? 0), thinking: base.thinking.slice(0, base.requestThinkingLength ?? 0) };
			break;
		}
		case 'text_delta': {
			const chunk = stringValue(event.text) ?? '';
			if (chunk) next = { ...base, text: base.text + chunk };
			break;
		}
		case 'thinking_delta': {
			const chunk = stringValue(event.text) ?? '';
			if (chunk) next = { ...base, thinking: base.thinking + chunk };
			break;
		}
		case 'tool_call_start': {
			const toolCallId = stringValue(event.tool_call_id) ?? '';
			if (!toolCallId) break;
			const newCall: SubAgentToolCall = {
				toolCallId,
				name: stringValue(event.tool_name) ?? '',
				args: stringValue(event.args) ?? '',
				state: 'started',
			};
			const existingCall = base.toolCalls.some((call) => call.toolCallId === toolCallId);
			// A repeated start without args keeps what the first one carried.
			next = { ...base, toolCalls: existingCall
				? base.toolCalls.map((call) => call.toolCallId === toolCallId
					? { ...call, name: newCall.name || call.name, args: newCall.args || call.args }
					: call)
				: [...base.toolCalls, newCall] };
			break;
		}
		case 'tool_call_args_delta': {
			const toolCallId = stringValue(event.tool_call_id) ?? '';
			const argsDelta = stringValue(event.args) ?? '';
			if (!toolCallId || !argsDelta) break;
			const exists = base.toolCalls.some((call) => call.toolCallId === toolCallId);
			next = {
				...base,
				toolCalls: exists
					? base.toolCalls.map((call) =>
							call.toolCallId === toolCallId ? { ...call, args: call.args + argsDelta } : call,
						)
					: [
							...base.toolCalls,
							{ toolCallId, name: stringValue(event.tool_name) ?? '', args: argsDelta, state: 'started' },
						],
			};
			break;
		}
		case 'tool_result': {
			const toolCallId = stringValue(event.tool_call_id) ?? '';
			if (!toolCallId) break;
			const result = stringValue(event.result) ?? '';
			const isError = Boolean(event.is_error);
			const finalState: SubAgentToolCall['state'] = isError ? 'error' : 'completed';
			const exists = base.toolCalls.some((call) => call.toolCallId === toolCallId);
			const updatedCalls: SubAgentToolCall[] = exists
				? base.toolCalls.map((call) =>
						call.toolCallId === toolCallId
							? { ...call, result, isError, state: finalState }
							: call,
					)
				: [
						...base.toolCalls,
						{
							toolCallId,
							name: stringValue(event.tool_name) ?? '',
							args: '',
							result,
							isError,
							state: finalState,
						},
					];
			next = { ...base, toolCalls: updatedCalls };
			break;
		}
	}

	return next === base && existing ? current : { ...current, [taskId]: next };
}

/**
 * A child that has ended runs none of its calls. Cancellation ends a call
 * without a result, so one still marked started is settled as aborted.
 */
function settledToolCalls(toolCalls: SubAgentToolCall[]): SubAgentToolCall[] {
  return toolCalls.some(call => call.state === 'started')
    ? toolCalls.map(call => (call.state === 'started' ? { ...call, state: 'aborted' as const } : call))
    : toolCalls;
}

/** Registry snapshots remain authoritative while asynchronous work outlives a turn. */
export function applySubAgentSnapshots(current: SubAgentTaskMap, snapshots: readonly SubAgentTaskSnapshot[], now = Date.now()): SubAgentTaskMap {
  let next = current;
  const live = new Set<string>();
  for (const snapshot of snapshots) {
    if (!snapshot || typeof snapshot.task_id !== 'string' || !snapshot.task_id) continue;
    const id = snapshot.task_id;
    live.add(id);
    const existing = current[id];
    // A child of the running turn streams live events, and its activity
    // snapshot already includes events still on their way: applying both
    // would repeat them. Snapshot activity describes detached children, or
    // a child this client has not seen yet (a reload).
    const detached = snapshot.detached !== false;
    const activity = snapshot.activity?.taskId === id && (detached || !existing) ? snapshot.activity : undefined;
    const base = activity ? { ...existing, ...activity } : existing;
    const status = snapshot.status === 'failed' ? 'error' : snapshot.status === 'cancelled' ? 'aborted'
      : ['pending', 'waiting_for_answer', 'completed'].includes(snapshot.status) ? snapshot.status as SubAgentTask['status']
      : activity?.status ?? (base && !isTerminalSubAgentStatus(base.status) ? base.status : 'running');
    const toolCalls = base?.toolCalls ?? [];
    next = { ...next, [id]: {
      ...base,
      taskId: id, parentToolCallId: base?.parentToolCallId ?? null, depth: base?.depth ?? 1,
      subagentType: snapshot.subagent_type ?? base?.subagentType ?? 'general-purpose',
      description: snapshot.description ?? base?.description ?? id,
      text: base?.text ?? '', thinking: base?.thinking ?? '',
      toolCalls: isTerminalSubAgentStatus(status) ? settledToolCalls(toolCalls) : toolCalls,
      startedAt: typeof snapshot.started_at === 'number' ? snapshot.started_at * 1000 : base?.startedAt ?? now,
      completedAt: typeof snapshot.completed_at === 'number' ? snapshot.completed_at * 1000 : base?.completedAt,
      // Registry snapshots carry bounded prefixes. Keep the full event payload
      // when it already contains that preview, including an empty live preview.
      output: existing?.output?.startsWith(activity?.output ?? snapshot.result ?? '') ? existing.output : activity?.output ?? snapshot.result ?? base?.output,
      error: existing?.error?.startsWith(activity?.error ?? snapshot.error ?? '') ? existing.error : activity?.error ?? snapshot.error ?? base?.error,
      retryAttempt: activity ? activity.retryAttempt : base?.retryAttempt,
      maxRetries: activity ? activity.maxRetries : base?.maxRetries,
      detached, canStop: snapshot.can_stop === true, status,
      totalTokens: typeof snapshot.total_tokens === 'number' ? snapshot.total_tokens : base?.totalTokens,
      modelName: snapshot.model_name ?? base?.modelName,
    } };
  }
  // A detached child missing from the registry has ended (its backend was
  // replaced, or its chat closed) without a terminal snapshot.
  for (const task of Object.values(next)) {
    if (task.detached && !live.has(task.taskId) && !isTerminalSubAgentStatus(task.status)) {
      next = { ...next, [task.taskId]: {
        ...task, status: 'aborted', canStop: false, completedAt: now, toolCalls: settledToolCalls(task.toolCalls),
      } };
    }
  }
  return next;
}

/**
 * Settle every sub-agent task (and its tool calls) still marked running once
 * the parent turn has ended: no further `sub_agent_event`s will arrive, so a
 * lingering `running` state would spin in the sub-agent panels forever.
 * Returns the same map reference when nothing needed settling.
 */
export function settleDanglingSubAgentTasks(
	current: SubAgentTaskMap,
	now = Date.now(),
	/** Monitored children, which the runtime detaches as their turn ends. */
	monitored: ReadonlySet<string> = new Set(),
): SubAgentTaskMap {
	let changed = false;
	const next: SubAgentTaskMap = {};
	for (const [taskId, task] of Object.entries(current)) {
		const danglingCalls = task.toolCalls.some((call) => call.state === 'started');
		const active = !isTerminalSubAgentStatus(task.status);
		if (task.detached || monitored.has(taskId) || !active && !danglingCalls) {
			next[taskId] = task;
			continue;
		}
		changed = true;
		next[taskId] = {
			...task,
			...(active ? NO_RETRY : {}),
			status: active ? 'aborted' : task.status,
			completedAt: task.completedAt ?? now,
			toolCalls: danglingCalls
				? task.toolCalls.map((call) =>
						call.state === 'started' ? { ...call, state: 'aborted' as const } : call,
					)
				: task.toolCalls,
		};
	}
	return changed ? next : current;
}

/**
 * A stream snapshot carries every task of its stream, so a snapshot entry
 * replaces the live copy of its task. Tasks missing from it belong to earlier
 * streams: finished ones stay as history, and active ones are settled, since
 * their stream ended while this client was not listening.
 */
export function mergeSubAgentSnapshot(
	current: SubAgentTaskMap,
	snapshot: SubAgentTaskMap | undefined,
	now = Date.now(),
): SubAgentTaskMap {
	if (!snapshot) return current;
	const earlier: SubAgentTaskMap = {};
	for (const [taskId, task] of Object.entries(current)) {
		if (!(taskId in snapshot)) earlier[taskId] = task;
	}
	const settled = settleDanglingSubAgentTasks(earlier, now);
	if (settled === earlier && Object.keys(snapshot).length === 0) return current;
	return { ...current, ...settled, ...snapshot };
}

export function subAgentTasksArray(tasks: SubAgentTaskMap): SubAgentTask[] {
	return Object.values(tasks).sort((a, b) => a.startedAt - b.startedAt);
}

export function findSubAgentTaskForToolCall(
	tasks: SubAgentTaskMap,
	parentToolCallId: string,
): SubAgentTask | null {
	return subAgentTasksArray(tasks).find((task) => task.parentToolCallId === parentToolCallId) ?? null;
}

export function formatSubAgentTaskStatus(task: SubAgentTask): string {
	if (task.status === 'completed') return 'completed';
	if (task.status === 'error') return 'failed';
	if (task.status === 'aborted') return 'stopped';
	if (task.status === 'waiting_for_connection') return 'waiting for network';
	if (task.status === 'retrying') return 'retrying';
	if (task.status === 'compacting') return 'compacting';
	if (task.status === 'awaiting_parent') return 'waiting for parent';
	return 'running';
}

export function formatSubAgentTaskPreviewLines(task: SubAgentTask): string[] {
	const lines = [`Delegated task [${formatSubAgentTaskStatus(task)}]`];
	const title = task.description.trim() || task.taskId;
	if (title) {
		lines.push(title);
	}
	if (task.output?.trim()) {
		lines.push(task.output.trim());
	} else if (task.error?.trim()) {
		lines.push(task.error.trim());
	} else if (task.text.trim()) {
		lines.push(task.text.trim());
	}
	if (task.toolCalls.length > 0) {
		const completed = task.toolCalls.filter((call) => call.state === 'completed').length;
		const failed = task.toolCalls.filter((call) => call.state === 'error').length;
		const suffix = failed > 0 ? `, ${String(failed)} failed` : '';
		lines.push(`${String(completed)}/${String(task.toolCalls.length)} delegated tool calls completed${suffix}`);
	}
	return lines;
}

export function formatSubAgentEventLine(event: SubAgentEvent): string | null {
	const description = event.description?.trim();
	if (event.kind === 'task_started') {
		return description ? `Delegated task started: ${sentenceText(description)}` : 'Delegated task started.';
	}
	if (event.kind === 'task_completed') {
		const output = event.output?.trim();
		return output ? `Delegated task completed: ${sentenceText(output)}` : 'Delegated task completed.';
	}
	if (event.kind === 'task_error') {
		const error = event.error?.trim();
		return error ? `Delegated task failed: ${sentenceText(error)}` : 'Delegated task failed.';
	}
	return null;
}
