import test from 'node:test';
import assert from 'node:assert/strict';

import {
	goalDivider,
	goalRoundEvent,
	goalRoundContent,
} from '../src/renderer/src/features/chat/lib/goal-transcript.ts';

// What a goal run reads as in the transcript: a divider where a round ended,
// and the next round's instruction as a bubble.

function row(metadata: Record<string, unknown>, content = 'runtime label') {
	return { role: 'status' as const, content, metadata };
}

function verdict(over: Record<string, unknown>) {
	return row({
		kind: 'goal_verdict', round: 18, max_rounds: 24, verdict: 'not_yet',
		phase: 'active', reason: 'two auth tests still fail', continuing: true, ...over,
	});
}

function roundEvent(goal: Record<string, unknown> | null) {
	return {
		kind: 'goal', event_id: 'goal_1', audience: 'model' as const,
		summary: 'Goal · round 19 of 24: rule out positional memory',
		...(goal ? { goal } : {}),
	};
}

test('a round that did not meet the goal says the run continues', () => {
	assert.deepEqual(goalDivider(verdict({})), {
		label: 'Round 18 · Goal not met, continuing',
		tone: 'progress',
		reason: 'two auth tests still fail',
	});
});

test('each way a round can end has its own divider', () => {
	assert.equal(goalDivider(verdict({ verdict: 'met' }))?.label, 'Round 18 · Goal met');
	assert.equal(goalDivider(verdict({ verdict: 'met' }))?.tone, 'met');
	assert.equal(goalDivider(verdict({ verdict: 'impossible' }))?.label, "Round 18 · Goal can't be met");
	assert.equal(goalDivider(verdict({ verdict: 'impossible' }))?.tone, 'blocked');
	// At a budget the loop still takes one turn -- the handover -- while paused.
	assert.equal(goalDivider(verdict({ phase: 'paused' }))?.label, 'Round 18 · Limit reached, wrapping up');
	// No turn follows: the no-progress guard, or the evaluator failing.
	assert.equal(goalDivider(verdict({ continuing: false, phase: 'paused' }))?.label, 'Round 18 · Goal not met, paused');
});

test('notices between rounds read as what happened', () => {
	assert.equal(
		goalDivider(row({ kind: 'goal_notice', event: 'deferred', round: 3 }))?.label,
		'Round 3 · Waiting for background work',
	);
	assert.equal(
		goalDivider(row({
			kind: 'goal_notice', event: 'retry', attempt: 1, max_attempts: 3, wait_seconds: 5, reason: 'overloaded',
		}))?.label,
		'Turn failed · retrying in 5s (1/3)',
	);
	assert.equal(
		goalDivider(row({ kind: 'goal_notice', event: 'failed', action: 'pause', reason: 'read timed out' }))?.label,
		'Goal paused: read timed out',
	);
	assert.equal(
		goalDivider(row({ kind: 'goal_notice', event: 'failed', action: 'clear', reason: 'model not found' }))?.tone,
		'blocked',
	);
});

test("a notice this build doesn't know keeps the runtime's own label", () => {
	// A newer runtime must never render as a blank line.
	assert.equal(goalDivider(row({ kind: 'goal_notice', event: 'something_new' }, 'Goal · something new'))?.label, 'Goal · something new');
	assert.equal(goalDivider(verdict({ round: 'x' }))?.label, 'runtime label');
});

test('rows that are not goal notices are left alone', () => {
	assert.equal(goalDivider(row({ kind: 'model_switch' })), null);
	assert.equal(goalDivider({ role: 'user', content: 'hi', metadata: { kind: 'goal_verdict', round: 1 } }), null);
	assert.equal(goalRoundEvent(row({ kind: 'runtime_event', runtime_event: { kind: 'steering_wakeup' } })), null);
	assert.equal(goalRoundEvent(row({ kind: 'runtime_event', runtime_event: roundEvent(null) }))?.kind, 'goal');
});

test("the round bubble names the round and says what the runtime asked it to do", () => {
	assert.deepEqual(
		goalRoundContent(roundEvent({ round: 19, max_rounds: 24, step: 'continue', instruction: 'Rule out positional memory.' })),
		{ title: 'Round 19', body: 'Rule out positional memory.' },
	);
	assert.deepEqual(
		goalRoundContent(roundEvent({ round: 24, max_rounds: 24, step: 'handover', instruction: 'x' })),
		{ title: 'Round 24', body: 'Write a handover of where the work stands' },
	);
	assert.deepEqual(
		goalRoundContent(roundEvent({ round: 5, max_rounds: 24, step: 'retry', instruction: null })),
		{ title: 'Round 5', body: 'Retry after an error' },
	);
	assert.deepEqual(
		goalRoundContent(roundEvent({ round: 5, max_rounds: 24, step: 'check_in', instruction: null })),
		{ title: 'Check-in', body: 'Check on the background work' },
	);
	assert.deepEqual(
		goalRoundContent(roundEvent({ round: 1, max_rounds: 24, step: 'resume', instruction: null })),
		{ title: 'Resumed', body: 'Carry on toward the goal' },
	);
	assert.deepEqual(
		goalRoundContent(roundEvent({ round: 1, max_rounds: 24, step: 'resume', instruction: 'two tests fail' })),
		{ title: 'Resumed', body: 'two tests fail' },
	);
});

test('a round row from before the structured fields keeps its summary', () => {
	const summary = { title: '', body: 'Goal · round 19 of 24: rule out positional memory' };
	assert.deepEqual(goalRoundContent(roundEvent(null)), summary);
	assert.deepEqual(
		goalRoundContent(roundEvent({ round: 19, max_rounds: 24, step: 'continue', instruction: '' })),
		summary,
	);
});

test('the wording is injectable', () => {
	const strings = {
		continuing: (r: number) => `C${r}`, wrappingUp: (r: number) => `W${r}`, notMetPaused: (r: number) => `P${r}`,
		met: (r: number) => `M${r}`, impossible: (r: number) => `I${r}`, deferred: (r: number) => `D${r}`,
		retrying: (w: number, a: number, m: number) => `R${w}${a}${m}`,
		failedPause: (x: string) => `FP${x}`, failedClear: (x: string) => `FC${x}`,
		label: 'L', roundTitle: (r: number) => `RT${r}`, checkInTitle: 'CT', resumeTitle: 'RS',
		handover: 'H', retry: 'RY', checkIn: 'CI', resume: 'RB',
	};
	assert.equal(goalDivider(verdict({}), strings)?.label, 'C18');
	assert.deepEqual(
		goalRoundContent(roundEvent({ round: 2, max_rounds: 24, step: 'continue', instruction: 'go' }), strings),
		{ title: 'RT2', body: 'go' },
	);
});
