import test from 'node:test';
import assert from 'node:assert/strict';

import { caretGlyph, isCaretVisible } from '../src/tui/composer-caret.js';

test('caretGlyph is a bar character when visible and a blank when hidden', () => {
	assert.equal(caretGlyph(true), '|');
	assert.equal(caretGlyph(false), ' ');
});

test('isCaretVisible alternates on even/odd ticks', () => {
	assert.equal(isCaretVisible(0), true);
	assert.equal(isCaretVisible(1), false);
	assert.equal(isCaretVisible(2), true);
	assert.equal(isCaretVisible(3), false);
});

test('isCaretVisible is true for tick 0 so the caret shows immediately', () => {
	assert.equal(isCaretVisible(0), true);
});
