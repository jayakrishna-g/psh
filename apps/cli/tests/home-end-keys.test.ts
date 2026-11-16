import test from 'node:test';
import assert from 'node:assert/strict';

import { parseHomeEnd } from '../src/tui/home-end-keys.js';

test('parseHomeEnd recognizes xterm home/end sequences', () => {
	assert.equal(parseHomeEnd('\x1b[H'), 'home');
	assert.equal(parseHomeEnd('\x1b[F'), 'end');
});

test('parseHomeEnd recognizes application-mode (ESC O) home/end', () => {
	assert.equal(parseHomeEnd('\x1bOH'), 'home');
	assert.equal(parseHomeEnd('\x1bOF'), 'end');
});

test('parseHomeEnd recognizes rxvt tilde variants', () => {
	assert.equal(parseHomeEnd('\x1b[1~'), 'home');
	assert.equal(parseHomeEnd('\x1b[4~'), 'end');
});

test('parseHomeEnd accepts the ESC-stripped form Ink passes through', () => {
	assert.equal(parseHomeEnd('[H'), 'home');
	assert.equal(parseHomeEnd('[F'), 'end');
	assert.equal(parseHomeEnd('OH'), 'home');
	assert.equal(parseHomeEnd('OF'), 'end');
	assert.equal(parseHomeEnd('[1~'), 'home');
	assert.equal(parseHomeEnd('[4~'), 'end');
});

test('parseHomeEnd returns null for ordinary input', () => {
	const ordinary: string[] = ['a', '\x7f', '\x01', 'ab', '', '\x1b', '[A', '[B'];
	for (const sequence of ordinary) {
		assert.equal(parseHomeEnd(sequence), null, `expected null for ${JSON.stringify(sequence)}`);
	}
});

test('parseHomeEnd does not treat the literal words home/end as keys', () => {
	assert.equal(parseHomeEnd('home'), null);
	assert.equal(parseHomeEnd('end'), null);
});
