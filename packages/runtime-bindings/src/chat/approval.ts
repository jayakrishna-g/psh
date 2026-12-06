import { formatApprovalRowSummary, type ApprovalSummaryArgs } from './tool-labels.js';
import type { PendingApproval, PendingInteraction } from '../core/types.js';

/** Show runtime-owned child command consent in the shared approval UI. */
export function subagentCommandApproval(pending: PendingInteraction | null | undefined): PendingApproval | null {
  if (pending?.kind !== 'elicitation' || !pending.request_id) return null;
  const payload = pending.payload;
  if (payload?.runtime_source !== 'subagent' || payload.server_alias !== 'subagents' || payload.elicitation_id !== pending.request_id) return null;
  const schema = payload.requested_schema as Record<string, any> | undefined;
  if (!schema || schema.properties?.approved?.type !== 'boolean') return null;
  const call = schema['x-cairnly-subagent-approval'];
  if (!call || typeof call.tool_call_id !== 'string' || !call.tool_call_id.trim()
      || typeof call.tool_name !== 'string' || !call.tool_name.trim()
      || !call.args || typeof call.args !== 'object' || Array.isArray(call.args)) return null;
  return {
    request_id: pending.request_id, response_transport: 'elicitation',
    tool_calls: [{ tool_call_id: call.tool_call_id, tool_name: call.tool_name, args: call.args }],
  };
}

export const ASK_USER_QUESTION_TOOL_NAME = 'ask_user_question';

/** Safecmd-style command approval decision (mirrors Pydantic ApprovalDecision). */
export type ApprovalDecisionWire = {
	approved: boolean;
	message?: string | null;
	persist?: boolean;
	/** fnmatch pattern to persist instead of the exact target (one of the
	 * server-provided `persist_options`). Only used when `persist` is true. */
	pattern?: string | null;
};

/** One persist-scope choice attached to an approval call by the server. */
export type PersistOptionWire = {
	label: string;
	pattern: string;
};

/** ask_user_question response keyed by tool_call_id in approval_response.answers. */
export type QuestionDecisionWire = {
	cancelled?: boolean;
	answers?: string[];
	message?: string | null;
};

export type ApprovalCallLike = {
	tool_call_id: string;
	tool_name: string;
	question_timeout_at?: number;
	args?: ApprovalSummaryArgs;
	reason?: string | null;
	persist_options?: PersistOptionWire[] | null;
	persist_scope?: 'chat' | 'none';
};

export type ParsedApprovalQuestion = {
	question: string;
	options: string[] | null;
	multiple: boolean;
	recommended: string | null;
};

export type ApprovalResponsePayload = {
	decisions: Record<string, ApprovalDecisionWire>;
	answers: Record<string, QuestionDecisionWire>;
};

export type PendingApprovalLike = {
	request_id: string;
	tool_calls: ApprovalCallLike[];
};

function stripServerPrefix(name: string): string {
	const idx = name.lastIndexOf(':');
	return idx >= 0 ? name.slice(idx + 1) : name;
}

function shorten(value: string, max = 240): string {
	if (value.length <= max) return value;
	return `${value.slice(0, max - 1)}…`;
}

function parseArgsObject(args: ApprovalSummaryArgs): Record<string, unknown> | null {
	if (args == null) return null;
	if (typeof args === 'object') return args;
	try {
		const parsed: unknown = JSON.parse(args);
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? parsed as Record<string, unknown>
			: null;
	} catch {
		return null;
	}
}

export function isQuestionApprovalCall(call: Pick<ApprovalCallLike, 'tool_name'>): boolean {
	return stripServerPrefix(call.tool_name).toLowerCase() === ASK_USER_QUESTION_TOOL_NAME;
}

export function parseApprovalQuestions(args: ApprovalSummaryArgs): ParsedApprovalQuestion[] {
	const obj = parseArgsObject(args);
	if (!obj) return [];
	const list = Array.isArray(obj.questions) ? obj.questions : [];
	const out: ParsedApprovalQuestion[] = [];
	for (const item of list) {
		if (!item || typeof item !== 'object') continue;
		const question = item as Record<string, unknown>;
		const text = typeof question.question === 'string' ? question.question.trim() : '';
		if (!text) continue;
		let options: string[] | null = null;
		if (Array.isArray(question.options)) {
			const filtered = question.options
				.filter((option): option is string => typeof option === 'string')
				.map((option) => option.trim())
				.filter(Boolean);
			options = filtered.length > 0 ? filtered : null;
		}
		const recommended =
			typeof question.recommended === 'string' &&
			options &&
			options.includes(question.recommended)
				? question.recommended
				: null;
		const multiple = question.multiple === true && options !== null;
		out.push({ question: text, options, multiple, recommended });
	}
	return out;
}

export function formatApprovalArgs(args: ApprovalSummaryArgs): string {
	if (args == null) return '';
	if (typeof args === 'string') return args;
	try {
		return JSON.stringify(args, null, 2);
	} catch {
		return String(args);
	}
}

export function formatApprovalCallSummary(call: ApprovalCallLike, maxLength = 240): string {
	const summary = formatApprovalRowSummary(call.tool_name, call.args);
	if (summary) return summary.text;
	const args = formatApprovalArgs(call.args).replace(/\s+/g, ' ').trim();
	return args ? `${call.tool_name} ${shorten(args, maxLength)}` : call.tool_name;
}

export function buildToolApprovalResponse(
	calls: ApprovalCallLike[],
	approved: boolean,
	options: {
		persist?: boolean;
		message?: string | null;
		/** Per-tool-call persist scope, keyed by tool_call_id. Values should
		 * come from the call's `persist_options`; omitted calls persist their
		 * exact target. */
		patterns?: Record<string, string>;
	} = {},
): ApprovalResponsePayload {
	const decisions: Record<string, ApprovalDecisionWire> = {};
	for (const call of calls) {
		if (isQuestionApprovalCall(call)) continue;
		if (!approved) {
			decisions[call.tool_call_id] = { approved: false, message: options.message ?? 'User denied.' };
			continue;
		}
		if (!options.persist) {
			decisions[call.tool_call_id] = { approved: true };
			continue;
		}
		const pattern = options.patterns?.[call.tool_call_id];
		decisions[call.tool_call_id] = pattern
			? { approved: true, persist: true, pattern }
			: { approved: true, persist: true };
	}
	return { decisions, answers: {} };
}

export function buildDenyApprovalResponse(
	calls: ApprovalCallLike[],
	message = 'User denied.',
): ApprovalResponsePayload {
	const decisions: Record<string, ApprovalDecisionWire> = {};
	const answers: Record<string, QuestionDecisionWire> = {};
	for (const call of calls) {
		if (isQuestionApprovalCall(call)) {
			answers[call.tool_call_id] = { cancelled: true, message: 'User cancelled.' };
		} else {
			decisions[call.tool_call_id] = { approved: false, message };
		}
	}
	return { decisions, answers };
}

export function buildQuestionAnswerResponse(
	call: ApprovalCallLike,
	answers: string[],
): ApprovalResponsePayload {
	return {
		decisions: {},
		answers: {
			[call.tool_call_id]: { cancelled: false, answers },
		},
	};
}

export function pendingApprovalFromEvent(event: unknown): PendingApprovalLike | null {
	if (!event || typeof event !== 'object') return null;
	const payload = event as Record<string, unknown>;
	if (payload.type !== 'approval_request' || typeof payload.request_id !== 'string') {
		return null;
	}
	return {
		request_id: payload.request_id,
		tool_calls: Array.isArray(payload.tool_calls)
			? payload.tool_calls.filter((call): call is ApprovalCallLike => {
				return Boolean(
					call &&
					typeof call === 'object' &&
					typeof (call as { tool_call_id?: unknown }).tool_call_id === 'string' &&
					typeof (call as { tool_name?: unknown }).tool_name === 'string',
				);
			})
			: [],
	};
}
