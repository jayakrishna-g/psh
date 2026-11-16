/**
 * Pure prompt-buffer state for the CLI composer: the prompt text plus a caret
 * position, with insertion, cursor movement, and deletion operations.
 *
 * Cursors index Unicode code points (not UTF-16 code units), so astral
 * characters such as emoji move and delete as one unit. All functions are
 * pure: each returns a new {@link PromptBuffer} and never mutates its input.
 */

export type PromptBuffer = {
	text: string;
	/** Caret position as a code point index (0 <= cursor <= code point count). */
	cursor: number;
};

/** Number of Unicode code points in `text`. */
function codePointLength(text: string): number {
	// Spreading a string yields code points, not UTF-16 units.
	return [...text].length;
}

/** The code point index of the character just after `index` (surrogate-pair safe). */
function nextCodePointIndex(text: string, index: number): number {
	if (index >= text.length) {
		return index;
	}
	const codeUnit = text.codePointAt(index) ?? 0;
	return index + (codeUnit > 0xffff ? 2 : 1);
}

/** The code point index of the character just before `index` (surrogate-pair safe). */
function previousCodePointIndex(text: string, index: number): number {
	if (index <= 0 || index > text.length) {
		return Math.max(0, index);
	}
	// A low surrogate at `index - 1` means a surrogate pair ends there.
	if (index >= 2) {
		const previousUnit = text.charCodeAt(index - 1);
		const maybeHigh = text.charCodeAt(index - 2);
		if (previousUnit >= 0xdc00 && previousUnit <= 0xdfff && maybeHigh >= 0xd800 && maybeHigh <= 0xdbff) {
			return index - 2;
		}
	}
	return index - 1;
}

export function createBuffer(text = '', cursor?: number): PromptBuffer {
	const points = codePointLength(text);
	return {
		text,
		cursor: cursor === undefined ? points : Math.max(0, Math.min(cursor, points)),
	};
}

export function insertText(buffer: PromptBuffer, insertion: string): PromptBuffer {
	const { text, cursor } = buffer;
	const safeCursor = Math.max(0, Math.min(cursor, text.length));
	return {
		text: text.slice(0, safeCursor) + insertion + text.slice(safeCursor),
		cursor: safeCursor + codePointLength(insertion),
	};
}

/** Move the caret by `delta` code points, clamped to [0, length]. */
export function moveCursor(buffer: PromptBuffer, delta: number): PromptBuffer {
	const points = codePointLength(buffer.text);
	return {
		...buffer,
		cursor: Math.max(0, Math.min(buffer.cursor + delta, points)),
	};
}

export function moveCursorHome(buffer: PromptBuffer): PromptBuffer {
	const lineStart = buffer.text.lastIndexOf('\n', buffer.cursor - 1);
	return {
		...buffer,
		cursor: lineStart < 0 ? 0 : lineStart + 1,
	};
}

export function moveCursorEnd(buffer: PromptBuffer): PromptBuffer {
	const newlineAfter = buffer.text.indexOf('\n', buffer.cursor);
	return {
		...buffer,
		cursor: newlineAfter < 0 ? buffer.text.length : newlineAfter,
	};
}

/** The `{ start, end }` code point offsets of the line containing `index`. */
function lineBounds(text: string, index: number): { start: number; end: number } {
	const start = text.lastIndexOf('\n', index - 1) + 1;
	const end = text.indexOf('\n', index) < 0 ? text.length : text.indexOf('\n', index);
	return { start, end };
}

/**
 * Move the caret one visual line up, preserving its column within the target
 * line (clamped to that line's length). A no-op on the first line.
 */
export function moveCursorLineUp(buffer: PromptBuffer): PromptBuffer {
	const { start } = lineBounds(buffer.text, buffer.cursor);
	if (start === 0) {
		return buffer;
	}
	const column = buffer.cursor - start;
	const previousStart = buffer.text.lastIndexOf('\n', start - 2) + 1;
	return {
		...buffer,
		cursor: previousStart + Math.min(column, start - 1 - previousStart),
	};
}

/**
 * Move the caret one visual line down, preserving its column within the
 * target line (clamped to that line's length). A no-op on the last line.
 */
export function moveCursorLineDown(buffer: PromptBuffer): PromptBuffer {
	const { end } = lineBounds(buffer.text, buffer.cursor);
	if (end >= buffer.text.length) {
		return buffer;
	}
	const column = buffer.cursor - lineBounds(buffer.text, buffer.cursor).start;
	const nextEnd = buffer.text.indexOf('\n', end + 1) < 0 ? buffer.text.length : buffer.text.indexOf('\n', end + 1);
	return {
		...buffer,
		cursor: end + 1 + Math.min(column, nextEnd - end - 1),
	};
}

/** Delete the code point before the caret (backspace), joining lines across a newline. */
export function deleteBackward(buffer: PromptBuffer): PromptBuffer {
	if (buffer.cursor <= 0) {
		return buffer;
	}
	const start = previousCodePointIndex(buffer.text, buffer.cursor);
	return {
		text: buffer.text.slice(0, start) + buffer.text.slice(buffer.cursor),
		cursor: start,
	};
}

/** Delete the code point under the caret (delete key), joining lines across a newline. */
export function deleteForward(buffer: PromptBuffer): PromptBuffer {
	if (buffer.cursor >= buffer.text.length) {
		return buffer;
	}
	const end = nextCodePointIndex(buffer.text, buffer.cursor);
	return {
		text: buffer.text.slice(0, buffer.cursor) + buffer.text.slice(end),
		cursor: buffer.cursor,
	};
}

/** Resolve the caret to a visible `{ line, column }` pair for rendering. */
export function cursorLineColumn(buffer: PromptBuffer): { line: number; column: number } {
	let line = 0;
	let column = 0;
	let index = 0;
	for (const character of buffer.text) {
		if (index >= buffer.cursor) {
			return { line, column };
		}
		if (character === '\n') {
			line += 1;
			column = 0;
		} else {
			column += 1;
		}
		index += character.length;
	}
	return { line, column };
}
