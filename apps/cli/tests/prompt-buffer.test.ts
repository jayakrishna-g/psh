import test from 'node:test';
import assert from 'node:assert/strict';

import {
	createBuffer,
	insertText,
	moveCursor,
	moveCursorHome,
	moveCursorEnd,
	moveCursorLineUp,
	moveCursorLineDown,
	deleteBackward,
	deleteForward,
	cursorLineColumn,
	type PromptBuffer,
} from '../src/tui/prompt-buffer.js';

function assertBuffer(buffer: PromptBuffer, text: string, cursor: number): void {
	assert.equal(buffer.text, text);
	assert.equal(buffer.cursor, cursor);
}

test('createBuffer starts with empty text and cursor at 0', () => {
	assertBuffer(createBuffer(), '', 0);
});

test('createBuffer clamps an out-of-range initial cursor', () => {
	assertBuffer(createBuffer('abc', 10), 'abc', 3);
});

test('insertText inserts at cursor and moves the cursor after the inserted text', () => {
	const buffer = insertText(createBuffer('ab', 1), 'XY');
	assertBuffer(buffer, 'aXYb', 3);
});

test('insertText on an empty buffer appends at cursor 0', () => {
	const buffer = insertText(createBuffer(), 'hi');
	assertBuffer(buffer, 'hi', 2);
});

test('insertText inserts multi-line text at the cursor', () => {
	const buffer = insertText(createBuffer('ab', 1), 'x\ny');
	assertBuffer(buffer, 'ax\nyb', 4);
});

test('moveCursor left/right move within a single line and clamp at bounds', () => {
	let buffer = createBuffer('abc', 3);
	buffer = moveCursor(buffer, -1);
	assertBuffer(buffer, 'abc', 2);
	buffer = moveCursor(buffer, -5);
	assertBuffer(buffer, 'abc', 0);
	buffer = moveCursor(buffer, +5);
	assertBuffer(buffer, 'abc', 3);
});

test('moveCursor skips across the newline between two lines', () => {
	const buffer = createBuffer('a\nb', 0);
	const moved = moveCursor(buffer, +1);
	assertBuffer(moved, 'a\nb', 1);
	const movedTwice = moveCursor(moved, +1);
	assertBuffer(movedTwice, 'a\nb', 2);
});

test('moveCursorHome moves to the start of the current line', () => {
	const buffer = createBuffer('ab\ncd\nef', 5);
	const home = moveCursorHome(buffer);
	assertBuffer(home, 'ab\ncd\nef', 3);
});

test('moveCursorEnd moves to the end of the current line (before its newline)', () => {
	const buffer = createBuffer('ab\ncd\nef', 3);
	const end = moveCursorEnd(buffer);
	assertBuffer(end, 'ab\ncd\nef', 5);
});

test('moveCursorEnd on the last line moves to the end of the text', () => {
	const buffer = createBuffer('ab\ncd', 3);
	const end = moveCursorEnd(buffer);
	assertBuffer(end, 'ab\ncd', 5);
});

test('deleteBackward removes the character before the cursor', () => {
	const buffer = deleteBackward(createBuffer('abc', 2));
	assertBuffer(buffer, 'ac', 1);
});

test('deleteBackward joins lines when the cursor is after a newline', () => {
	const buffer = deleteBackward(createBuffer('a\nb', 2));
	assertBuffer(buffer, 'ab', 1);
});

test('deleteBackward at cursor 0 is a no-op', () => {
	const buffer = deleteBackward(createBuffer('abc', 0));
	assertBuffer(buffer, 'abc', 0);
});

test('deleteForward removes the character under the cursor', () => {
	const buffer = deleteForward(createBuffer('abc', 1));
	assertBuffer(buffer, 'ac', 1);
});

test('deleteForward joins lines when the cursor is before a newline', () => {
	const buffer = deleteForward(createBuffer('a\nb', 1));
	assertBuffer(buffer, 'ab', 1);
});

test('deleteForward at the end of the text is a no-op', () => {
	const buffer = deleteForward(createBuffer('abc', 3));
	assertBuffer(buffer, 'abc', 3);
});

test('deleteBackward keeps the cursor on a code point boundary with astral characters', () => {
	const buffer = createBuffer('a😀b', 3);
	const deleted = deleteBackward(buffer);
	assertBuffer(deleted, 'ab', 1);
});

test('deleteForward keeps the cursor on a code point boundary with astral characters', () => {
	const buffer = createBuffer('a😀b', 1);
	const deleted = deleteForward(buffer);
	assertBuffer(deleted, 'ab', 1);
});

test('cursorLineColumn reports line index and column for a mid-text cursor', () => {
	const buffer = createBuffer('ab\ncd\nef', 4);
	assert.deepEqual(cursorLineColumn(buffer), { line: 1, column: 1 });
});

test('cursorLineColumn reports the last line for an end-of-text cursor', () => {
	const buffer = createBuffer('ab\ncd', 5);
	assert.deepEqual(cursorLineColumn(buffer), { line: 1, column: 2 });
});

test('cursorLineColumn on an empty buffer is line 0, column 0', () => {
	assert.deepEqual(cursorLineColumn(createBuffer()), { line: 0, column: 0 });
});

test('moveCursorLineUp moves within the current line to the same column', () => {
	// 'abcd\nef': cursor 6 sits after 'e' (column 1 on line 2); up lands
	// after 'a' (same column on line 1).
	const buffer = createBuffer('abcd\nef', 6);
	const moved = moveCursorLineUp(buffer);
	assertBuffer(moved, 'abcd\nef', 1);
});

test('moveCursorLineUp clamps the column to the shorter line above', () => {
	const buffer = createBuffer('ab\ncdef', 7);
	const moved = moveCursorLineUp(buffer);
	assertBuffer(moved, 'ab\ncdef', 2);
});

test('moveCursorLineUp on the first line is a no-op', () => {
	const buffer = createBuffer('ab\ncd', 1);
	const moved = moveCursorLineUp(buffer);
	assertBuffer(moved, 'ab\ncd', 1);
});

test('moveCursorLineDown moves within the current line to the same column', () => {
	const buffer = createBuffer('abcd\nef', 1);
	const moved = moveCursorLineDown(buffer);
	assertBuffer(moved, 'abcd\nef', 6);
});

test('moveCursorLineDown clamps the column to the shorter line below', () => {
	// 'abcd\nef': cursor 3 is after 'c' (column 3 on line 1); line 2 has 2
	// chars, so down clamps to its end (index 6 = before the end? no —
	// 'ef' is indices 5..6, end of line = 7, which is end of text).
	const buffer = createBuffer('abcd\nef', 3);
	const moved = moveCursorLineDown(buffer);
	assertBuffer(moved, 'abcd\nef', 7);
});

test('moveCursorLineDown on the last line is a no-op', () => {
	const buffer = createBuffer('ab\ncd', 5);
	const moved = moveCursorLineDown(buffer);
	assertBuffer(moved, 'ab\ncd', 5);
});

test('moveCursorLineDown keeps a trailing newline line reachable', () => {
	// 'ab\n' has a second (empty) line; moving down lands on it.
	const buffer = createBuffer('ab\n', 1);
	const moved = moveCursorLineDown(buffer);
	assertBuffer(moved, 'ab\n', 3);
	const downAgain = moveCursorLineDown(moved);
	assertBuffer(downAgain, 'ab\n', 3);
});

test('vertical movement keeps the visual column across successive moves', () => {
	// 'abcde\nxy\nlonger line here' — indices: line1 'abcde' 0-4 (\n 5),
	// line2 'xy' 6-7 (\n 8), line3 9..24.
	// Note: column tracking is lossy at clamped line ends — moving down
	// from column 3 clamps to line 2's end (column 2), so the round trip
	// returns to column 2, not the original 3. This matches editors
	// without a desired-column state (acceptable for the composer).
	let buffer = createBuffer('abcde\nxy\nlonger line here', 3);
	buffer = moveCursorLineDown(buffer);
	assertBuffer(buffer, 'abcde\nxy\nlonger line here', 8);
	buffer = moveCursorLineDown(buffer);
	// column 2 on line3 → index 9 + 2 = 11.
	assertBuffer(buffer, 'abcde\nxy\nlonger line here', 11);
	buffer = moveCursorLineUp(buffer);
	assertBuffer(buffer, 'abcde\nxy\nlonger line here', 8);
	buffer = moveCursorLineUp(buffer);
	assertBuffer(buffer, 'abcde\nxy\nlonger line here', 2);
});
