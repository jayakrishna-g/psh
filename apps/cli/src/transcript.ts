import type { StructuredMessage } from 'cairnly-runtime-bindings';
import type { SubAgentTaskMap } from 'cairnly-runtime-bindings/sub-agent';

import type { ContentPart } from 'cairnly-runtime-bindings';

import {
	renderMessageBlock,
	renderedRowCount,
	settledPartCount,
	type RenderedMessageBlock,
} from './timeline.js';

export type FrozenItem = {
	id: string;
	block: RenderedMessageBlock;
};

type TranscriptOptions = {
	subAgentTasks?: SubAgentTaskMap;
	/** Which chat this transcript belongs to, so its progress survives a switch. */
	sessionKey?: string;
	/** Terminal width, for measuring how many rows rendered text occupies. */
	columns?: number;
	/** Rows the live area may use before its head is printed instead. */
	maxLiveRows?: number;
};

/**
 * How far one chat's transcript has been printed into a message.
 *
 * `chars` is how much of the part at `parts` has been printed. Text is
 * printed from its start as it grows, so the boundary part is usually the
 * sentence being written.
 */
type Cursor = { parts: number; chars: number };

type SessionProgress = {
	printed: Record<string, Cursor>;
	/** The message that was streaming last, whose id a reload replaces. */
	streamingId: string | null;
	/** The text already printed for the boundary part, to detect a reset. */
	printedText: Record<string, string>;
};

export type TranscriptState = {
	/** Blocks already printed: handed to `<Static>`, drawn once, never redrawn. */
	frozen: FrozenItem[];
	/** The tail still changing; the only block re-drawn every frame. */
	live: RenderedMessageBlock | null;
	sessionKey: string;
	sessions: Record<string, SessionProgress>;
};

// The composer, its status bar and the notice line need the rest of the
// screen. A live area as tall as the terminal is what makes Ink clear the
// screen — and the scrollback — on every frame.
const DEFAULT_MAX_LIVE_ROWS = 12;
const DEFAULT_COLUMNS = 80;

export function createTranscriptState(sessionKey = ''): TranscriptState {
	return { frozen: [], live: null, sessionKey, sessions: {} };
}

function progressOf(state: TranscriptState, sessionKey: string): SessionProgress {
	return state.sessions[sessionKey] ?? { printed: {}, streamingId: null, printedText: {} };
}

/**
 * Whether the message can still grow or change: the newest assistant message
 * of a turn that has not ended. A persisted record always carries a
 * `finishReason`, so a reloaded chat is entirely history.
 */
function isStreaming(message: StructuredMessage | undefined, isLast: boolean): boolean {
	if (!message || !isLast || message.role !== 'assistant') {
		return false;
	}
	return message.finishReason == null;
}

/** Add a block once, keyed, so `<Static>` never prints it a second time. */
function addFrozen(frozen: FrozenItem[], ids: Set<string>, item: FrozenItem): void {
	if (ids.has(item.id)) return;
	ids.add(item.id);
	frozen.push(item);
}

function segmentId(messageId: string, from: Cursor, to: Cursor | 'end'): string {
	const toKey = to === 'end' ? 'end' : `${String(to.parts)}.${String(to.chars)}`;
	return `${messageId}:${String(from.parts)}.${String(from.chars)}-${toKey}`;
}

/** The content parts from `cursor` on: whole parts, with the head text trimmed. */
function partsFrom(parts: readonly ContentPart[], cursor: Cursor): ContentPart[] {
	const head = parts[cursor.parts];
	const rest = parts.slice(cursor.parts + 1);
	if (!head) return [];
	if (cursor.chars <= 0) return [head, ...rest];
	if (head.type !== 'text') return [head, ...rest];
	return [{ ...head, content: head.content.slice(cursor.chars) }, ...rest];
}

/**
 * The content parts in `[from, to)`, truncated at both ends.
 *
 * A cursor is a position, not an element: `(parts, 0)` is the start of that
 * part. So an end cursor with `chars === 0` means "stop before this part",
 * which is what keeps a boundary part from being printed twice.
 */
function partsBetween(parts: readonly ContentPart[], from: Cursor, to: Cursor): ContentPart[] {
	if (to.parts < from.parts) return [];

	if (to.parts === from.parts) {
		const part = parts[from.parts];
		if (!part) return [];
		if (part.type === 'text' && (from.chars > 0 || to.chars > 0)) {
			const end = to.chars > 0 ? to.chars : part.content.length;
			const keep = part.content.slice(from.chars, end);
			return keep ? [{ ...part, content: keep }] : [];
		}
		return to.chars > 0 || from.chars === 0 ? [part] : [];
	}

	const out: ContentPart[] = [];
	const head = parts[from.parts];
	if (head) {
		if (head.type === 'text' && from.chars > 0) {
			const keep = head.content.slice(from.chars);
			if (keep) out.push({ ...head, content: keep });
		} else {
			out.push(head);
		}
	}
	out.push(...parts.slice(from.parts + 1, to.parts));
	const tail = parts[to.parts];
	if (tail && to.chars > 0) {
		if (tail.type === 'text') {
			const keep = tail.content.slice(0, to.chars);
			if (keep) out.push({ ...tail, content: keep });
		} else {
			out.push(tail);
		}
	}
	return out;
}

/**
 * Recompute the transcript for the current messages.
 *
 * A long turn is a single assistant message holding many parts. Rendering it
 * as one live block made that block far taller than the terminal, which Ink 5
 * answers by clearing the terminal — and its scrollback — on every frame: the
 * symptom users saw as a missing closing summary and repeated lines.
 *
 * Two bounds keep the live area small:
 *
 * 1. Parts whose state can no longer change are printed once and never
 *    redrawn (`settledPartCount`).
 * 2. Whatever remains is measured in terminal rows, not line objects, and
 *    everything above the budget is printed too — a long paragraph is one
 *    line but dozens of rows.
 *
 * Printing is keyed and cursor-tracked, so nothing is printed twice.
 */
export function advanceTranscript(
	previous: TranscriptState,
	messages: readonly StructuredMessage[],
	options: TranscriptOptions = {},
): TranscriptState {
	const sessionKey = options.sessionKey ?? previous.sessionKey;
	const columns = options.columns ?? DEFAULT_COLUMNS;
	const maxLiveRows = options.maxLiveRows ?? DEFAULT_MAX_LIVE_ROWS;
	const ids = new Set(previous.frozen.map((item) => item.id));
	const frozen = [...previous.frozen];
	const progress = progressOf(previous, sessionKey);
	const printed = { ...progress.printed };
	const printedText = { ...progress.printedText };
	let streamingId = progress.streamingId;
	let live: RenderedMessageBlock | null = null;

	const print = (message: StructuredMessage, from: Cursor, to: Cursor): void => {
		const id = segmentId(message.id, from, to);
		if (ids.has(id)) return;
		const contentParts = partsBetween(message.contentParts, from, to);
		// A range that renders nothing (whitespace between parts) still marks
		// progress, but must not print an empty block.
		if (contentParts.length === 0) return;
		addFrozen(frozen, ids, {
			id,
			block: renderMessageBlock(
				{ ...message, contentParts: contentParts as StructuredMessage['contentParts'] },
				// Later segments continue a message already introduced.
				{ ...options, includeHeader: from.parts === 0 && from.chars === 0 },
			),
		});
	};

	const last = messages[messages.length - 1];
	// A turn is streamed under a local message id and comes back from the
	// runtime under its committed id. Its printed prefix is already on screen,
	// so the cursor moves across — otherwise the reloaded copy is printed
	// again. Only within one chat: another chat's ids mean nothing here.
	if (
		streamingId
		&& last
		&& last.id !== streamingId
		&& !messages.some((message) => message.id === streamingId)
	) {
		const carried = printed[streamingId];
		if (carried && !printed[last.id]) {
			printed[last.id] = carried;
		}
		delete printed[streamingId];
	}

	for (const [index, message] of messages.entries()) {
		const parts = message.contentParts ?? [];
		const streaming = isStreaming(message, index === messages.length - 1);
		let cursor = printed[message.id] ?? { parts: 0, chars: 0 };

		// A reset stream rebuilds the message content in place. If the text this
		// cursor assumed has changed, its printed prefix no longer describes
		// what is on screen: start over rather than continue from a stale point.
		const printedForPart = printedText[message.id];
		if (printedForPart !== undefined) {
			const part = parts[cursor.parts];
			const text = part?.type === 'text' ? part.content.slice(0, cursor.chars) : '';
			if (text !== printedForPart) {
				cursor = { parts: 0, chars: 0 };
				delete printedText[message.id];
			}
		}

		if (!streaming) {
			if (cursor.parts === 0 && cursor.chars === 0) {
				// A finished message that was never split: one block, header included.
				addFrozen(frozen, ids, { id: message.id, block: renderMessageBlock(message, options) });
			} else {
				print(message, cursor, { parts: parts.length, chars: 0 });
				printed[message.id] = { parts: parts.length, chars: 0 };
			}
			continue;
		}

		// Print what has settled since the last call: those parts can no longer
		// change, so they never need to be redrawn.
		const settled = settledPartCount(parts);
		if (settled > cursor.parts) {
			print(message, cursor, { parts: settled, chars: 0 });
			cursor = { parts: settled, chars: 0 };
			delete printedText[message.id];
			printed[message.id] = cursor;
		}

		// Then bound the remainder by terminal rows, printing its head. Text is
		// printed from its start as it grows, so the boundary is a character
		// offset into the part being written, not a part index. The loop is
		// bounded by the character budget rather than the part count: one
		// long paragraph needs many steps.
		const budget = (message.contentParts ?? []).reduce(
			(total, part) => total + (part.type === 'text' ? part.content.length : 1),
			0,
		) + 4;
		for (let guard = 0; guard < budget; guard += 1) {
			const block = renderMessageBlock(
				{ ...message, contentParts: partsFrom(parts, cursor) as StructuredMessage['contentParts'] },
				{ ...options, includeHeader: cursor.parts === 0 && cursor.chars === 0 },
			);
			// Always show the remainder when it fits, or when printing more
			// cannot help. Never leave the live area empty while text remains.
			if (renderedRowCount(block, columns) <= maxLiveRows) {
				live = block;
				break;
			}
			const advanced = advanceCursor(parts, cursor, columns);
			// Nothing left that printing could shrink (a single unbreakable
			// line, or the final part): show it rather than drop it.
			if (!advanced) {
				live = block;
				break;
			}
			print(message, cursor, advanced);
			cursor = advanced;
			printed[message.id] = cursor;
			const part = parts[cursor.parts];
			if (part?.type === 'text') {
				printedText[message.id] = part.content.slice(0, cursor.chars);
			} else {
				delete printedText[message.id];
			}
		}
		// The budget expired with text still live: show it rather than drop it.
		live ??= renderMessageBlock(
			{ ...message, contentParts: partsFrom(parts, cursor) as StructuredMessage['contentParts'] },
			{ ...options, includeHeader: cursor.parts === 0 && cursor.chars === 0 },
		);
		streamingId = message.id;
	}

	return {
		frozen,
		live,
		sessionKey,
		sessions: { ...previous.sessions, [sessionKey]: { printed, streamingId, printedText } },
	};
}

/**
 * Move a cursor forward by roughly one terminal row of a text part.
 *
 * Text is split at a newline or at the column boundary, so a long paragraph or
 * a bullet list is printed progressively instead of all at once. Any other
 * part moves as a whole.
 */
function advanceCursor(
	parts: readonly ContentPart[],
	cursor: Cursor,
	columns: number,
): Cursor | null {
	const part = parts[cursor.parts];
	if (!part) return null;
	if (part.type === 'text') {
		const rest = part.content.slice(cursor.chars);
		const newline = rest.indexOf('\n');
		// Prefer a line break; otherwise take about one wrapped row.
		if (newline >= 0) {
			const next = cursor.chars + newline + 1;
			if (next < part.content.length) {
				return { parts: cursor.parts, chars: next };
			}
		}
		const step = Math.max(1, columns);
		const chopped = cursor.chars + step;
		if (chopped < part.content.length) {
			return { parts: cursor.parts, chars: chopped };
		}
		// The whole part is printed; continue with the next one.
		if (cursor.parts + 1 < parts.length) {
			return { parts: cursor.parts + 1, chars: 0 };
		}
		return null;
	}
	if (cursor.parts + 1 < parts.length) {
		return { parts: cursor.parts + 1, chars: 0 };
	}
	return null;
}

/**
 * Re-split the transcript after the terminal changed size.
 *
 * The live block was split for the width it was built at, and the same lines
 * reflow to many more rows when the window narrows. Recomputing is what keeps
 * the live area inside its row budget; measured at the width it was *not* built
 * for, a block that fitted at 200 columns can take three times the budget at 40,
 * which sends Ink back to clearing the screen and its scrollback.
 *
 * Nothing re-runs the split on a resize by itself — that is the component's job
 * — so this is the call it makes. The cursor keeps the recompute from printing
 * on-screen text a second time: a narrower width only ever moves the boundary
 * backwards, into lines already printed.
 */
export function reflowTranscript(
	previous: TranscriptState,
	messages: readonly StructuredMessage[],
	options: TranscriptOptions = {},
): TranscriptState {
	return advanceTranscript(previous, messages, options);
}

/**
 * End the turn: print whatever the streamed message still owes and leave
 * nothing live.
 *
 * A stream can stop ahead of the cursor (text arriving after the last freeze),
 * so the remainder is printed here. The cursor keeps this from reprinting what
 * is already on screen.
 */
export function finalizeTranscript(
	previous: TranscriptState,
	messages: readonly StructuredMessage[],
	options: TranscriptOptions = {},
): TranscriptState {
	return advanceTranscript(
		previous,
		messages.map((message, index) =>
			index === messages.length - 1 && message.role === 'assistant' && message.finishReason == null
				? { ...message, finishReason: 'stop' }
				: message,
		),
		options,
	);
}
