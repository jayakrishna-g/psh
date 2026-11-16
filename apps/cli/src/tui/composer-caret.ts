/**
 * Rendering helpers that turn a prompt buffer into caret-aware display lines
 * for the CLI composer. Pure string work — the Ink component in
 * `composer.tsx` maps these rows onto `<Text>` elements.
 */

export type CaretLine = {
	/** Text on this line before the caret glyph (empty for non-caret lines). */
	before: string;
	/** Text on this line after the caret glyph (empty for non-caret lines). */
	after: string;
	/** True on the sole line of an empty prompt (placeholder territory). */
	showPlaceholder: boolean;
	/** True only on the line that hosts the caret glyph. */
	hasCaret: boolean;
};

/**
 * The caret glyph for the current blink phase: a thin bar when visible,
 * a plain space (same width) when hidden, so the line never reflows.
 */
export function caretGlyph(visible: boolean): string {
	return visible ? '|' : ' ';
}

/** Blink phase test: visible on even ticks, hidden on odd ticks. */
export function isCaretVisible(tick: number): boolean {
	return tick % 2 === 0;
}

/**
 * Split the prompt text into display lines with exactly one caret line.
 * `cursor` is a code point index, clamped into range.
 */
export function splitWithCaret(value: string, cursor: number): CaretLine[] {
	const lines = value.split('\n');
	const safeCursor = Math.max(0, Math.min(cursor, [...value].length));

	// Walk code points to find which line and column the caret falls on.
	let lineIndex = 0;
	let column = 0;
	let index = 0;
	while (index < safeCursor && lineIndex < lines.length) {
		const line = lines[lineIndex] ?? '';
		if (index + [...line].length < safeCursor || index + line.length < safeCursor) {
			// Caret is beyond this line: it sits on (or after) its newline.
			if (lineIndex === lines.length - 1) {
				break;
			}
			index += line.length + 1; // +1 for the newline
			lineIndex += 1;
			column = 0;
			continue;
		}
		column = safeCursor - index;
		break;
	}

	return lines.map((line, i) => {
		if (i !== lineIndex) {
			return { before: line, after: '', showPlaceholder: false, hasCaret: false };
		}
		const characters = [...line];
		const before = characters.slice(0, column).join('');
		const after = characters.slice(column).join('');
		return {
			before,
			after,
			showPlaceholder: value.length === 0,
			hasCaret: true,
		};
	});
}
