import type { ContentPart, StructuredMessage } from 'cairnly-runtime-bindings';
import {
	findSubAgentTaskForToolCall,
	formatSubAgentTaskPreviewLines,
	type SubAgentTaskMap,
} from 'cairnly-runtime-bindings/sub-agent';
import { renderMarkdownToTerminal } from './markdown.js';

export type RenderedLine = {
	text: string;
	dim?: boolean;
};

/**
 * Terminal columns a character occupies: East Asian wide characters, emoji and
 * other full-width symbols are two, the rest one.
 */
function charWidth(codePoint: number): number {
	if (codePoint === 0) return 0;
	// Combining marks and zero-width joiners take no column.
	if (
		(codePoint >= 0x0300 && codePoint <= 0x036f)
		|| codePoint === 0x200b
		|| codePoint === 0x200d
		|| (codePoint >= 0xfe00 && codePoint <= 0xfe0f)
	) {
		return 0;
	}
	return (
		(codePoint >= 0x1100 && codePoint <= 0x115f)
		|| (codePoint >= 0x2e80 && codePoint <= 0xa4cf)
		|| (codePoint >= 0xac00 && codePoint <= 0xd7a3)
		|| (codePoint >= 0xf900 && codePoint <= 0xfaff)
		|| (codePoint >= 0xfe30 && codePoint <= 0xfe6f)
		|| (codePoint >= 0xff00 && codePoint <= 0xff60)
		|| (codePoint >= 0xffe0 && codePoint <= 0xffe6)
		|| (codePoint >= 0x1f300 && codePoint <= 0x1f64f)
		|| (codePoint >= 0x1f900 && codePoint <= 0x1f9ff)
		|| (codePoint >= 0x20000 && codePoint <= 0x3fffd)
	) ? 2 : 1;
}

/**
 * Terminal rows one rendered line occupies at `columns`.
 *
 * This is what the terminal actually consumes, which is not the same as the
 * number of lines: a long paragraph is one line object but many rows. Getting
 * this wrong is what made Ink's redraw erase too little and later clear the
 * screen.
 */
export function displayRowCount(text: string, columns: number): number {
	if (columns <= 0) return 1;
	if (!text) return 1;
	let rows = 1;
	let used = 0;
	for (const char of text) {
		const width = charWidth(char.codePointAt(0) ?? 0);
		if (used + width > columns) {
			rows += 1;
			used = 0;
		}
		used += width;
	}
	return rows;
}

/** Terminal rows a rendered block occupies, including its blank separators. */
export function renderedRowCount(block: RenderedMessageBlock, columns: number): number {
	return block.lines.reduce((total, line) => total + displayRowCount(line.text, columns), 0);
}

export type RenderedMessageBlock = {
	id: string;
	role: string;
	lines: RenderedLine[];
};

function rolePrefix(message: StructuredMessage): { label: string; color: string } {
	if (message.role === 'user') {
		return { label: '❯ You', color: 'blueBright' };
	}
	if (message.role === 'assistant') {
		const model = message.modelName ? ` (${message.modelName})` : '';
		return { label: `❯ Assistant${model}`, color: 'greenBright' };
	}
	if (message.role === 'system') {
		return { label: '❯ System', color: 'yellow' };
	}
	if (message.role === 'plan') {
		return { label: '❯ Plan', color: 'yellow' };
	}
	return { label: '❯ Status', color: 'gray' };
}

function renderPartLines(part: ContentPart, subAgentTasks: SubAgentTaskMap = {}): RenderedLine[] {
	if (part.type === 'text') {
		if (!part.content.trim()) {
			return [];
		}
		const rendered = renderMarkdownToTerminal(part.content);
		return rendered.split('\n').map((line) => ({ text: line }));
	}

	if (part.type === 'reasoning') {
		if (!part.content.trim()) {
			return [];
		}
		return [{ text: `  (thinking... ${String(part.content.length)} chars)`, dim: true }];
	}

	if (part.type === 'tool_call') {
		const stateIcon = part.state === 'completed' ? '✓' : part.state === 'error' ? '✗' : '⟳';
		const line = `  ⚡ ${part.name} [${stateIcon} ${part.state}]`;
		const lines: RenderedLine[] = [{ text: line, dim: part.state === 'completed' }];
		if (part.args && part.state !== 'completed') {
			const truncated = part.args.length > 120 ? `${part.args.slice(0, 120)}…` : part.args;
			lines.push({ text: `     ${truncated}`, dim: true });
		}
		if (part.output?.trim()) {
			const output = part.output.trim();
			const summary = output.length > 100 ? `${output.slice(0, 100)}…` : output;
			lines.push({ text: `     ${summary}`, dim: !part.isError });
		}
		if (part.mcpApp) {
			lines.push({ text: `     MCP App: ${part.mcpApp.resourceUri}`, dim: true });
		}
		if (part.name === 'task') {
			const task = findSubAgentTaskForToolCall(subAgentTasks, part.id);
			if (task) {
				for (const taskLine of formatSubAgentTaskPreviewLines(task)) {
					lines.push({ text: `     ${taskLine}`, dim: task.status === 'completed' });
				}
			}
		}
		return lines;
	}

	if (part.type === 'tool_result') {
		const errorTag = part.isError ? ' [error]' : '';
		const output = part.output?.trim() || '';
		const summary = output.length > 100 ? `${output.slice(0, 100)}…` : output;
		const lines: RenderedLine[] = [{ text: `  ← ${part.name}${errorTag}`, dim: !part.isError }];
		if (summary) {
			lines.push({ text: `     ${summary}`, dim: true });
		}
		return lines;
	}

	if (part.type === 'elicitation') {
		const status = part.state === 'pending' ? 'pending' : part.state;
		const lines: RenderedLine[] = [
			{ text: `  ? Runtime request [${status}]`, dim: part.state !== 'pending' },
		];
		if (part.serverAlias) {
			lines.push({ text: `     ${part.serverAlias}`, dim: true });
		}
		if (part.message.trim()) {
			lines.push({ text: `     ${part.message.trim()}`, dim: part.state !== 'pending' });
		}
		if (part.url) {
			lines.push({ text: `     ${part.url}`, dim: true });
		}
		if (part.state === 'pending') {
			lines.push({ text: '     Use /accept, /decline, or /cancel-request.', dim: true });
		}
		return lines;
	}

	return [];
}

/**
 * Whether a content part is final: it will never render differently again.
 *
 * Text and reasoning only change while they are the last part, because deltas
 * append to the tail. A tool call and an elicitation carry state that flips in
 * place, so they are final only once settled.
 */
function isFinalPart(part: ContentPart, isLast: boolean): boolean {
	if (part.type === 'tool_call') {
		return part.state !== 'started' && part.state !== 'running';
	}
	if (part.type === 'elicitation') {
		return part.state !== 'pending';
	}
	return !isLast;
}

/**
 * How many leading parts of a streaming assistant message are final.
 *
 * The transcript freezes that prefix into `<Static>` (printed once, never
 * redrawn) and leaves only the tail live, so a long turn never builds a
 * viewport-tall dynamic block. The tail keeps everything from the first part
 * that can still change, which is normally just the text being written.
 */
export function settledPartCount(parts: readonly ContentPart[]): number {
	let count = 0;
	while (count < parts.length && isFinalPart(parts[count] as ContentPart, count === parts.length - 1)) {
		count += 1;
	}
	return count;
}

export function renderMessageBlock(
	message: StructuredMessage,
	options: { subAgentTasks?: SubAgentTaskMap; includeHeader?: boolean } = {},
): RenderedMessageBlock {
	const { label } = rolePrefix(message);
	// A message split into printed segments shows its header in the first one
	// only; the later segments continue the same message.
	const lines: RenderedLine[] = options.includeHeader === false ? [] : [{ text: label }];

	if (message.role === 'plan') {
		const name = message.plan?.name || message.plan?.slug || 'Plan';
		const active = message.plan?.isActive ? ' [active]' : '';
		lines.push({ text: `  ${name}${active}` });
		return {
			id: message.id,
			role: message.role,
			lines,
		};
	}

	for (const part of message.contentParts) {
		lines.push(...renderPartLines(part, options.subAgentTasks));
	}

	// Whole-message fallback: only a message with no parts renders its raw
	// content, so a printed segment never repeats it.
	if (message.contentParts.length === 0 && message.content.trim()) {
		if (message.role === 'assistant') {
			const rendered = renderMarkdownToTerminal(message.content);
			lines.push(...rendered.split('\n').map((line) => ({ text: line })));
		} else {
			lines.push({ text: `  ${message.content}` });
		}
	}

	return {
		id: message.id,
		role: message.role,
		lines,
	};
}

export function renderNotice(text: string): RenderedLine[] {
	return [{ text: `  ${text}`, dim: true }];
}
