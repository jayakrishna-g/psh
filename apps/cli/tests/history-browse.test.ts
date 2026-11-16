import test from 'node:test';
import assert from 'node:assert/strict';

import {
	initialHistoryState,
	browseOlder,
	browseNewer,
	recordEdit,
	recordSubmit,
	replaceHistory,
} from '../src/tui/history-browse.js';
import type { HistoryState } from '../src/tui/history-browse.js';

test('browseOlder from a draft loads the newest entry and snapshots the draft', () => {
	const state = initialHistoryState('my draft');
	state.history = ['a', 'b'];
	const result = browseOlder(state);
	assert.equal(result.load, 'b');
	assert.equal(result.browsingIndex, 1);
	assert.equal(result.draft, 'my draft');
});

test('browseOlder walks to older entries and clamps at the first', () => {
	let state: HistoryState = { history: ['a', 'b'], browsingIndex: 1, draft: 'draft' };
	let result = browseOlder(state);
	assert.equal(result.load, 'a');
	assert.equal(result.browsingIndex, 0);
	state = result;
	result = browseOlder(state);
	assert.equal(result.load, null);
	assert.equal(result.browsingIndex, 0);
});

test('browseNewer walks back and restores the draft past the newest entry', () => {
	let state: HistoryState = { history: ['a', 'b'], browsingIndex: 0, draft: 'draft' };
	let result = browseNewer(state);
	assert.equal(result.load, 'b');
	state = result;
	result = browseNewer(state);
	assert.equal(result.load, 'draft');
	assert.equal(result.browsingIndex, null);
});

test('browseNewer from the draft is a no-op', () => {
	const state: HistoryState = { history: ['a'], browsingIndex: null, draft: 'draft' };
	const result = browseNewer(state);
	assert.equal(result.load, null);
});

test('editing a history entry updates the draft, so ↓ restores the EDIT', () => {
	// Regression: the user pressed ↑, edited the loaded entry, navigated
	// ↑/↓ — the edit was silently discarded and the original entry came
	// back. The edit must fork into the draft slot.
	let state: HistoryState = { history: ['a', 'b'], browsingIndex: 1, draft: 'original draft' };
	// User edits entry 'b' into 'b-edited'.
	state = recordEdit(state, 'b-edited');
	assert.equal(state.draft, 'b-edited');
	// Navigate away to 'a', then back down: past the newest entry restores
	// the draft, which is the edit.
	let result = browseOlder(state);
	assert.equal(result.load, 'a');
	state = result;
	result = browseNewer(state);
	assert.equal(result.load, 'b');
	state = result;
	result = browseNewer(state);
	assert.equal(result.load, 'b-edited');
	assert.equal(result.browsingIndex, null);
});

test('editing while on the draft just updates the draft', () => {
	const state = recordEdit({ history: ['a'], browsingIndex: null, draft: 'x' }, 'xy');
	assert.equal(state.draft, 'xy');
});

test('recordSubmit appends and resets to an empty draft', () => {
	let state: HistoryState = { history: ['a'], browsingIndex: 0, draft: 'whatever' };
	state = recordSubmit(state, 'b');
	assert.deepEqual(state.history, ['a', 'b']);
	assert.equal(state.browsingIndex, null);
	assert.equal(state.draft, '');
});

test('recordSubmit skips a consecutive duplicate submission', () => {
	let state: HistoryState = { history: ['a', 'b'], browsingIndex: null, draft: '' };
	state = recordSubmit(state, 'b');
	assert.deepEqual(state.history, ['a', 'b']);
});

test('recordSubmit keeps only the last 100 entries', () => {
	let state = initialHistoryState();
	state.history = Array.from({ length: 100 }, (_, i) => `msg-${String(i)}`);
	state = recordSubmit(state, 'msg-100');
	assert.equal(state.history.length, 100);
	assert.equal(state.history[0], 'msg-1');
	assert.equal(state.history[99], 'msg-100');
});

test('replaceHistory reseeds history and keeps browsing state', () => {
	const state: HistoryState = { history: ['old'], browsingIndex: 0, draft: 'keep' };
	const next = replaceHistory(state, ['n1', 'n2']);
	assert.deepEqual(next.history, ['n1', 'n2']);
	assert.equal(next.draft, 'keep');
});

test('browseOlder with empty history is a no-op', () => {
	const state = initialHistoryState('draft');
	const result = browseOlder(state);
	assert.equal(result.load, null);
});

test('free typing before entering history is captured in the snapshot', () => {
	// The regression: typing updated only the composer buffer, never
	// historyState.draft, so entering history snapshotted a stale (often
	// empty) draft and ↓ restored the placeholder.
	let state: HistoryState = { history: ['a', 'b'], browsingIndex: null, draft: '' };
	// User types 'my unsent draft' — the composer must call recordEdit.
	state = recordEdit(state, 'my unsent draft');
	let result = browseOlder(state);
	assert.equal(result.load, 'b');
	assert.equal(result.draft, 'my unsent draft');
	// One ↓ from the newest entry leaves history and restores the draft.
	result = browseNewer(result);
	assert.equal(result.load, 'my unsent draft');
	assert.equal(result.browsingIndex, null);
});
