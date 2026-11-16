import assert from 'node:assert/strict';
import test from 'node:test';
import {
	DEFAULT_GOAL_PILL_STRINGS,
	formatElapsed,
	goalPillView,
} from '../src/renderer/src/features/chat/composer/goal-pill-view.ts';
import type { GoalStatus } from '../../../packages/runtime-bindings/src/core/types.ts';

function goal(over: Partial<GoalStatus> = {}): GoalStatus {
	return {
		id: 'goal_1',
		objective: 'tests in tests/auth pass',
		phase: 'active',
		rounds: 3,
		max_rounds: 24,
		rounds_left: 21,
		no_progress_rounds: 0,
		failed_evaluations: 0,
		tokens_spent: 0,
		max_tokens: null,
		waiting_on_work: false,
		elapsed_seconds: 0,
		blocked_reason: null,
		last_verdict: null,
		created_at: '2026-10-18T00:00:00+00:00',
		armed: true,
		runnable: true,
		...over,
	};
}

test('no goal shows nothing', () => {
	assert.equal(goalPillView(null), null);
	assert.equal(goalPillView(undefined), null);
});

test('an armed active goal reads as active, and can be paused and edited', () => {
	const view = goalPillView(goal());

	assert.equal(view?.tone, 'running');
	assert.equal(view?.status, 'Goal active');
	assert.equal(view?.objective, 'tests in tests/auth pass');
	// Three rounds judged, so the one in progress is the fourth -- numbered
	// as the transcript numbers it.
	assert.equal(view?.rounds, 'Round 4 of 24');
	assert.equal(view?.canPause, true);
	assert.equal(view?.canResume, false);
	assert.equal(view?.canEdit, true);
});

test('a goal restored from disk is idle, and resume is what arms it', () => {
	// The failure this guards: calling an unarmed goal active would claim a
	// loop is in progress when nothing is happening, and offering no resume
	// would leave the user with a goal they cannot start.
	const view = goalPillView(goal({ armed: false, runnable: false }));

	assert.equal(view?.tone, 'idle');
	assert.equal(view?.status, 'Goal set');
	assert.equal(view?.canResume, true);
	assert.equal(view?.canPause, false);
});

test('a paused goal offers resume, not pause, and can still be edited', () => {
	// A Stop pauses the goal; raising its turn limit is done by editing it.
	const view = goalPillView(goal({ phase: 'paused', armed: false, runnable: false }));

	assert.equal(view?.tone, 'paused');
	assert.equal(view?.status, 'Goal paused');
	assert.equal(view?.canResume, true);
	assert.equal(view?.canPause, false);
	assert.equal(view?.canEdit, true);
});

test('a met goal says so, says how many rounds it took, and is not editable', () => {
	// "Round 3 of 24" beside "Goal met" reads as though 21 rounds were left
	// undone, which is the opposite of what happened.
	const view = goalPillView(goal({ phase: 'complete', armed: false, runnable: false }));

	assert.equal(view?.tone, 'met');
	assert.equal(view?.status, 'Goal met');
	assert.equal(view?.rounds, 'Rounds: 3');
	assert.equal(view?.canPause, false);
	assert.equal(view?.canResume, false);
	assert.equal(view?.canEdit, false);
	assert.equal(view?.canClear, true);
});

test('a blocked goal keeps its condition in the row and explains why in the details', () => {
	const view = goalPillView(goal({
		phase: 'blocked',
		armed: false,
		runnable: false,
		blocked_reason: 'the repository has no tests/auth directory',
		last_verdict: { verdict: 'impossible', reason: 'the repository has no tests/auth directory', at: 'x', failed: false },
	}));

	assert.equal(view?.tone, 'blocked');
	assert.equal(view?.status, 'Goal blocked');
	assert.equal(view?.objective, 'tests in tests/auth pass');
	assert.equal(view?.reason, 'the repository has no tests/auth directory');
	assert.equal(view?.canEdit, false);
});

test('token spend is shown once there is any, grouped for reading', () => {
	assert.equal(goalPillView(goal({ tokens_spent: 0 }))?.tokens, '');
	assert.equal(goalPillView(goal({ tokens_spent: 1234567 }))?.tokens, '1,234,567 tokens');
});

test('a token budget is shown as spend against it, even before any spend', () => {
	// Otherwise setting a budget looks like it did not take.
	assert.equal(goalPillView(goal({ tokens_spent: 4000, max_tokens: 50000 }))?.tokens, '4,000 of 50,000 tokens');
	assert.equal(goalPillView(goal({ tokens_spent: 0, max_tokens: 50000 }))?.tokens, '0 of 50,000 tokens');
});

test('the last verdict is the reason the run continues', () => {
	const view = goalPillView(goal({
		last_verdict: { verdict: 'not_yet', reason: 'two tests still fail', at: 'x', failed: false },
	}));

	assert.equal(view?.reason, 'two tests still fail');
	assert.equal(view?.hasDetails, true);
});

test('a multi-line condition is flattened to one line', () => {
	const view = goalPillView(goal({ objective: 'tests pass\n\nand   lint  is clean' }));

	assert.equal(view?.objective, 'tests pass and lint is clean');
});

test('strings are translatable, and every tone has a status', () => {
	const strings = {
		status: { running: 'R', idle: 'I', paused: 'P', met: 'M', blocked: 'B', waiting: 'W' },
		rounds: (r: number, m: number) => `${r}of${m}`,
		roundsTaken: (r: number) => `took${r}`,
		tokens: (s: string) => `T${s}`,
		tokensOfBudget: (s: string, b: string) => `T${s}of${b}`,
	};
	const cases: Array<[Partial<GoalStatus>, string]> = [
		[{}, 'R'],
		[{ armed: false }, 'I'],
		[{ waiting_on_work: true }, 'W'],
		[{ phase: 'paused' }, 'P'],
		[{ phase: 'complete' }, 'M'],
		[{ phase: 'blocked', blocked_reason: 'nope' }, 'B'],
	];
	for (const [over, status] of cases) {
		assert.equal(goalPillView(goal(over), strings)?.status, status);
	}
	assert.equal(goalPillView(goal({ tokens_spent: 5 }), strings)?.rounds, '4of24');
	assert.equal(goalPillView(goal({ phase: 'complete' }), strings)?.rounds, 'took3');
	assert.equal(goalPillView(goal({ tokens_spent: 5 }), strings)?.tokens, 'T5');
});

test('a deferred round reads as waiting, not working', () => {
	// The failure this prevents: a goal whose round was deferred for a
	// background shell or a subagent is armed and active, so without this it
	// renders as active while in fact no turn will run until that work lands.
	const view = goalPillView(goal({ waiting_on_work: true }));

	assert.equal(view?.tone, 'waiting');
	assert.equal(view?.status, 'Goal waiting');
	// Still its own run: the rounds still count, and it can still be paused.
	assert.equal(view?.rounds, 'Round 4 of 24');
	assert.equal(view?.canPause, true);
	assert.equal(view?.canResume, false);
});

test('waiting only applies to a goal that is actually armed', () => {
	const view = goalPillView(goal({ armed: false, waiting_on_work: true }));

	assert.equal(view?.tone, 'idle');
	assert.equal(view?.canResume, true);
});

test('a finished goal is never shown as waiting', () => {
	for (const phase of ['complete', 'blocked'] as const) {
		const view = goalPillView(goal({ phase, armed: false, waiting_on_work: true }));
		assert.notEqual(view?.tone, 'waiting', phase);
	}
});

test('durations read at a glance, and never go negative', () => {
	assert.equal(formatElapsed(0), '0s');
	assert.equal(formatElapsed(45), '45s');
	assert.equal(formatElapsed(59), '59s');
	assert.equal(formatElapsed(60), '1m');
	assert.equal(formatElapsed(3599), '59m');
	assert.equal(formatElapsed(3600), '1h 0m');
	assert.equal(formatElapsed(4800), '1h 20m');
	// A clock that moved backwards must not print "-3s".
	assert.equal(formatElapsed(-10), '0s');
	assert.equal(formatElapsed(1.9), '1s');
});

test('the clock counts up only while the loop is armed', () => {
	// The strip derives a live clock from the reported duration; a paused or
	// finished goal must hold its number rather than keep counting.
	assert.equal(goalPillView(goal({ elapsed_seconds: 185 }))?.ticking, true);
	assert.equal(goalPillView(goal({ waiting_on_work: true, elapsed_seconds: 185 }))?.ticking, true);
	for (const over of [
		{ phase: 'paused' as const, armed: false },
		{ armed: false },
		{ phase: 'complete' as const, armed: false },
	]) {
		assert.equal(goalPillView(goal({ ...over, elapsed_seconds: 185 }))?.ticking, false, JSON.stringify(over));
	}
	assert.equal(goalPillView(goal({ elapsed_seconds: 185 }))?.elapsedSeconds, 185);
});

test('an achieved goal keeps its duration; a blocked one shows none', () => {
	// A blocked goal's number would be the time spent discovering it was
	// impossible, which is not something anyone needs reported back.
	assert.equal(goalPillView(goal({ phase: 'complete', armed: false, elapsed_seconds: 240 }))?.showElapsed, true);
	assert.equal(goalPillView(goal({ phase: 'blocked', armed: false, blocked_reason: 'x', elapsed_seconds: 240 }))?.showElapsed, false);
});

test('a stopped goal with no timer recorded shows no duration, a live one always does', () => {
	// A record written before the timer existed reports zero; claiming a run
	// of 0 seconds is wrong for it, but a run that just started is at 0s.
	assert.equal(goalPillView(goal({ phase: 'paused', armed: false, elapsed_seconds: 0 }))?.showElapsed, false);
	assert.equal(goalPillView(goal({ elapsed_seconds: 0 }))?.showElapsed, true);
});

test('details exist only when there is something in them', () => {
	assert.equal(
		goalPillView(goal({ phase: 'complete', armed: false, rounds: 0, tokens_spent: 0, last_verdict: null }))?.hasDetails,
		false,
	);
	assert.equal(goalPillView(goal())?.hasDetails, true, 'an active goal always has its rounds');
});

test('the round in progress never reads past the cap', () => {
	// A goal paused at its cap has judged every round; there is no 25th.
	assert.equal(goalPillView(goal({ phase: 'paused', armed: false, rounds: 24 }))?.rounds, 'Round 24 of 24');
	assert.equal(goalPillView(goal({ phase: 'complete', rounds: 1 }))?.rounds, 'Rounds: 1');
});

test('a run parked on an approval says so, instead of looking busy', () => {
	// Reported from beta: "goal mode was stuck multiple times waiting for me
	// ... I was not at desk and waited more than 30+ mins". The run is stopped
	// on the user, and no round advances until they answer -- so no new
	// verdict and no new status line either. Reading "Goal active" in that
	// state is what makes a stalled run look like a working one.
	const running = goal({ last_verdict: { verdict: 'not_yet', reason: 'two call sites left' } });

	const busy = goalPillView(running);
	const parked = goalPillView(running, undefined, { awaitingApproval: true });

	assert.equal(busy?.tone, 'running');
	assert.equal(parked?.tone, 'waiting');
	assert.match(parked!.status, /approval/i);
	// Not the background-work wait: that one is the agent waiting on itself
	// and is not worth interrupting anyone for.
	assert.notEqual(parked!.status, DEFAULT_GOAL_PILL_STRINGS.status.waiting);
	// The round and spend details still show: they are the context someone
	// coming back to a stalled run needs.
	assert.equal(parked!.rounds, busy!.rounds);
	assert.equal(parked!.reason, busy!.reason);
});

test('an approval outranks a wait on background work', () => {
	// A deferred round and a pending approval can both be true: the turn that
	// asked has not ended, and the round behind it waits on a shell. Only the
	// approval needs the user, and only it never ends on its own.
	const view = goalPillView(goal({ waiting_on_work: true }), undefined, { awaitingApproval: true });

	assert.equal(view?.tone, 'waiting');
	assert.equal(view?.status, DEFAULT_GOAL_PILL_STRINGS.awaitingApproval);
	assert.equal(view?.canPause, true);
});

test('an approval does not relabel a goal that is not running', () => {
	for (const fields of [{ phase: 'paused', armed: false }, { armed: false }] as const) {
		const view = goalPillView(goal(fields), undefined, { awaitingApproval: true });
		assert.doesNotMatch(view!.status, /approval/i, JSON.stringify(fields));
	}
});

test('an approval does not relabel a goal that is already finished', () => {
	// `met` and `blocked` are terminal: nothing is waiting on an approval,
	// whatever the composer happens to be showing.
	for (const phase of ['complete', 'blocked'] as const) {
		const view = goalPillView(
			goal({ phase, armed: false, runnable: false, blocked_reason: 'no network' }),
			undefined,
			{ awaitingApproval: true },
		);
		assert.doesNotMatch(view!.status, /approval/i, phase);
	}
});

