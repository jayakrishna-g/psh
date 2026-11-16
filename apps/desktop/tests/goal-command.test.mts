import assert from 'node:assert/strict';
import test from 'node:test';
import {
	GOAL_CONDITION_MAX_LENGTH,
	describeGoal,
	parseGoalCommand,
} from '../src/renderer/src/features/chat/composer/goal-command.ts';

test('/goal <condition> sets the condition', () => {
	assert.deepEqual(parseGoalCommand('/goal tests in tests/auth pass'), {
		kind: 'set',
		condition: 'tests in tests/auth pass',
	});
});

test('a bare /goal asks for status', () => {
	assert.deepEqual(parseGoalCommand('/goal'), { kind: 'status' });
	assert.deepEqual(parseGoalCommand('  /goal  '), { kind: 'status' });
});

test('clear has the aliases people will try', () => {
	for (const word of ['clear', 'stop', 'off', 'reset', 'none', 'cancel', 'CLEAR', 'Stop']) {
		assert.deepEqual(parseGoalCommand(`/goal ${word}`), { kind: 'clear' }, word);
	}
});

test('an ordinary prompt is never eaten', () => {
	// The failure that would matter: swallowing a message the user meant to
	// send. Only a leading `/goal`, as a whole word, is a command.
	for (const text of [
		'what is our goal here',
		'/goals for the sprint',
		'explain /goal to me',
		'/goalkeeper',
		'',
		'/plan',
	]) {
		assert.equal(parseGoalCommand(text), null, text);
	}
});

test('a multi-line condition survives', () => {
	const condition = 'tests pass\nand ruff is clean';
	assert.deepEqual(parseGoalCommand(`/goal ${condition}`), { kind: 'set', condition });
});

test('an oversized condition is caught before the round trip', () => {
	const parsed = parseGoalCommand(`/goal ${'x'.repeat(GOAL_CONDITION_MAX_LENGTH + 1)}`);
	assert.equal(parsed?.kind, 'too-long');
	assert.equal(GOAL_CONDITION_MAX_LENGTH, 4000);
});

test('a condition exactly at the cap is accepted', () => {
	const parsed = parseGoalCommand(`/goal ${'x'.repeat(GOAL_CONDITION_MAX_LENGTH)}`);
	assert.equal(parsed?.kind, 'set');
});

// ── status line ──────────────────────────────────────────────────────────────

test('status distinguishes running from merely set', () => {
	// A goal restored from disk is active but not armed. Saying "active" alone
	// would claim a run is in progress when nothing is happening.
	const base = { objective: 'x', phase: 'active', rounds: 2, max_rounds: 24 };
	assert.match(describeGoal({ ...base, armed: true }), /running/);
	assert.match(describeGoal({ ...base, armed: false }), /not running/);
});

test('status reports the terminal phases plainly', () => {
	assert.match(
		describeGoal({ objective: 'tests pass', phase: 'complete', rounds: 3, max_rounds: 24, armed: false }),
		/Goal met/,
	);
	assert.match(
		describeGoal({
			objective: 'x', phase: 'blocked', rounds: 3, max_rounds: 24, armed: false,
			blocked_reason: 'the API no longer exists',
		}),
		/cannot be met: the API no longer exists/,
	);
});

test('status carries the evaluator reason, which is the steering signal', () => {
	assert.match(
		describeGoal({
			objective: 'x', phase: 'active', rounds: 1, max_rounds: 24, armed: true,
			last_verdict: { reason: 'two call sites left' },
		}),
		/two call sites left/,
	);
});

test('no goal says how to set one', () => {
	assert.match(describeGoal(null), /\/goal <condition>/);
});

test('every status line can be translated', () => {
	// The repo translates everything user-facing; a hardcoded English toast
	// would be the one untranslated string in the composer.
	const zh = {
		none: '未设置目标',
		met: (o: string) => `目标已达成：${o}`,
		blocked: (r: string) => `目标无法达成：${r}`,
		running: (n: number, m: number, o: string) => `进行中（${n}/${m}）：${o}`,
		paused: (n: number, m: number, o: string) => `已暂停（${n}/${m}）：${o}`,
		idle: (n: number, m: number, o: string) => `未运行（${n}/${m}）：${o}`,
		reasonSuffix: (r: string) => ` — ${r}`,
	};
	const goal = { objective: '目标', phase: 'active', rounds: 1, max_rounds: 24, armed: true };

	assert.equal(describeGoal(null, zh), '未设置目标');
	assert.match(describeGoal(goal, zh), /进行中（1\/24）/);
	assert.match(describeGoal({ ...goal, phase: 'complete' }, zh), /目标已达成/);
});


test('the status reports duration and spend, not only the round', () => {
	// Claude Code's /goal status reports the condition, how long it has been
	// running, the turns evaluated, the spend and the latest reason. Ours was
	// reporting only the condition and the round.
	const line = describeGoal({
		objective: 'tests pass', phase: 'active', rounds: 3, max_rounds: 24, armed: true,
		elapsed_seconds: 185, tokens_spent: 4000, max_tokens: 50000,
		last_verdict: { reason: 'two still fail' },
	});

	assert.match(line, /tests pass/);
	assert.match(line, /round 3 of 24/);
	assert.match(line, /3m/);
	assert.match(line, /4,000\/50,000 tokens/);
	assert.match(line, /two still fail/);
});

test('an achieved goal still reports its duration, turns and spend', () => {
	// "If no goal is active but one was achieved earlier in the session, the
	// status shows the achieved condition along with its duration, turn count
	// and token spend."
	const line = describeGoal({
		objective: 'tests pass', phase: 'complete', rounds: 4, max_rounds: 24, armed: false,
		elapsed_seconds: 240, tokens_spent: 12500,
	});

	assert.match(line, /met/i);
	assert.match(line, /tests pass/);
	assert.match(line, /4m/);
	assert.match(line, /12,500 tokens/);
});

test('a goal with nothing to report adds no empty parenthetical', () => {
	const line = describeGoal({
		objective: 'tests pass', phase: 'active', rounds: 0, max_rounds: 24, armed: true,
		elapsed_seconds: 0, tokens_spent: 0, max_tokens: null,
	});

	assert.doesNotMatch(line, /\(\)/);
	assert.doesNotMatch(line, /\( \)/);
});

test('a goal can be given its own budget', () => {
	// Beta feedback: "the timeout for goal may/can be changed by user". The
	// runtime has taken both bounds since the first cut; only the command
	// could not say them.
	assert.deepEqual(parseGoalCommand('/goal --rounds 40 the tests pass'), {
		kind: 'set', condition: 'the tests pass', maxRounds: 40,
	});
	assert.deepEqual(parseGoalCommand('/goal --tokens 5M the tests pass'), {
		kind: 'set', condition: 'the tests pass', maxTokens: 5_000_000,
	});
	// Both, either order, `=` or space, any case, and `k`/`_` because a token
	// budget is written in millions and nobody wants to count zeroes.
	assert.deepEqual(parseGoalCommand('/goal --tokens=500k --ROUNDS 8 ship it'), {
		kind: 'set', condition: 'ship it', maxRounds: 8, maxTokens: 500_000,
	});
	assert.deepEqual(parseGoalCommand('/goal --tokens 1_500_000 ship it'), {
		kind: 'set', condition: 'ship it', maxTokens: 1_500_000,
	});
});

test('a budget is only read before the condition', () => {
	// A condition is free text and may well mention a flag. Eating that would
	// change what the user asked for.
	assert.deepEqual(parseGoalCommand('/goal document the --tokens flag'), {
		kind: 'set', condition: 'document the --tokens flag',
	});
	// And a bare condition still carries no bounds at all, so the runtime's
	// own defaults apply rather than something this layer invented.
	assert.deepEqual(parseGoalCommand('/goal the tests pass'), {
		kind: 'set', condition: 'the tests pass',
	});
});

test('an unreadable budget is refused, not ignored', () => {
	// Silently dropping it is worse: the run then spends against a cap the
	// user believes they set.
	assert.deepEqual(parseGoalCommand('/goal --rounds soon the tests pass'), {
		kind: 'bad-bound', flag: 'rounds', value: 'soon',
	});
	assert.deepEqual(parseGoalCommand('/goal --tokens 0 the tests pass'), {
		kind: 'bad-bound', flag: 'tokens', value: '0',
	});
});

test('flags with no condition after them are new limits for the goal already set', () => {
	// `/goal --rounds 40` on its own has no condition to set, but it does say
	// what the user wants: more (or fewer) rounds for the run in progress.
	// Reading it as status dropped that cap without a word.
	assert.deepEqual(parseGoalCommand('/goal --rounds 40'), { kind: 'limits', maxRounds: 40 });
	assert.deepEqual(parseGoalCommand('/goal --tokens 2m --rounds 8'), {
		kind: 'limits', maxRounds: 8, maxTokens: 2_000_000,
	});
	// A bare `/goal` is still status.
	assert.deepEqual(parseGoalCommand('/goal'), { kind: 'status' });
});

