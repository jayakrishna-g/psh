import test from 'node:test';
import assert from 'node:assert/strict';

import { splitWithCaret } from '../src/tui/composer-caret.js';

test('splitWithCaret on an empty value puts the caret on the only line', () => {
	assert.deepEqual(splitWithCaret('', 0), [
		{ before: '', after: '', showPlaceholder: true, hasCaret: true },
	]);
});

test('splitWithCaret on single-line text splits around the caret position', () => {
	assert.deepEqual(splitWithCaret('hello', 2), [
		{ before: 'he', after: 'llo', showPlaceholder: false, hasCaret: true },
	]);
});

test('splitWithCaret at end of text has everything in before', () => {
	assert.deepEqual(splitWithCaret('hi', 2), [
		{ before: 'hi', after: '', showPlaceholder: false, hasCaret: true },
	]);
});

test('splitWithCaret splits multi-line text at the caret line', () => {
	assert.deepEqual(splitWithCaret('ab\ncd\nef', 4), [
		{ before: 'ab', after: '', showPlaceholder: false, hasCaret: false },
		{ before: 'c', after: 'd', showPlaceholder: false, hasCaret: true },
		{ before: 'ef', after: '', showPlaceholder: false, hasCaret: false },
	]);
});

test('splitWithCaret marks only the caret line by splitting it', () => {
	const lines = splitWithCaret('ab\ncd\nef', 3);
	assert.deepEqual(lines[1], { before: '', after: 'cd', showPlaceholder: false, hasCaret: true });
	const before = lines.map((line) => line.before);
	assert.deepEqual(before, ['ab', '', 'ef']);
});

test('splitWithCaret handles a caret sitting on a newline', () => {
	// Cursor 2 in "ab\ncd" is right before the newline: the caret renders at
	// the end of line 0, and line 1 stays a plain line.
	const lines = splitWithCaret('ab\ncd', 2);
	assert.deepEqual(lines, [
		{ before: 'ab', after: '', showPlaceholder: false, hasCaret: true },
		{ before: 'cd', after: '', showPlaceholder: false, hasCaret: false },
	]);
});

test('splitWithCaret clamps an out-of-range cursor to the end', () => {
	assert.deepEqual(splitWithCaret('hi', 99), [
		{ before: 'hi', after: '', showPlaceholder: false, hasCaret: true },
	]);
});

test('splitWithCaret keeps astral characters whole on the caret line', () => {
	const lines = splitWithCaret('a😀b', 2);
	assert.deepEqual(lines, [
		{ before: 'a😀', after: 'b', showPlaceholder: false, hasCaret: true },
	]);
});

test('splitWithCaret marks exactly one caret line in multi-line text', () => {
	// The composer renders a caret glyph per line, so it needs an explicit
	// hasCaret flag to know which line hosts the caret. Regression guard for
	// the bug where the glyph was rendered at the end of every line after
	// the external editor produced multi-line content.
	const lines = splitWithCaret('ab\ncd\nef', 3);
	assert.deepEqual(
		lines.map((line) => line.hasCaret),
		[false, true, false],
	);
});

test('splitWithCaret puts hasCaret on the last line at end of text', () => {
	const lines = splitWithCaret('ab\ncd', 5);
	assert.deepEqual(
		lines.map((line) => line.hasCaret),
		[false, true],
	);
});
