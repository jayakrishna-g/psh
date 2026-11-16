import assert from 'node:assert/strict';
import test from 'node:test';
import { parseGoalCommand } from '../src/renderer/src/features/chat/composer/goal-command.ts';
import {
	newChatGoalFrom,
	runGoalCommand,
	setNewChatGoal,
	type GoalApi,
} from '../src/renderer/src/features/chat/composer/run-goal-command.ts';

const GOAL = {
	id: 'goal_1', objective: 'tests pass', phase: 'active', rounds: 0, max_rounds: 24,
	rounds_left: 24, no_progress_rounds: 0, failed_evaluations: 0, blocked_reason: null,
	last_verdict: null, created_at: '2026-01-01T00:00:00Z', armed: true, runnable: true,
};

function harness(overrides: Partial<GoalApi> = {}) {
	const calls: string[] = [];
	const notes: string[] = [];
	const fails: string[] = [];
	const writes: unknown[][] = [];
	const api: GoalApi = {
		fetch: async () => { calls.push('fetch'); return GOAL as never; },
		set: async (...args) => { calls.push('set'); writes.push(args); return GOAL as never; },
		update: async (...args) => {
			calls.push('update');
			writes.push(args);
			const [, , , , change] = args;
			return { ...GOAL, max_rounds: change.maxRounds ?? GOAL.max_rounds } as never;
		},
		clear: async () => { calls.push('clear'); return null as never; },
		...overrides,
	};
	const deps = {
		runtimeUrl: 'http://127.0.0.1:1', workspaceId: 'ws1', chatId: 'c1',
		notify: (m: string) => notes.push(m), fail: (m: string) => fails.push(m), api,
	};
	return { calls, notes, fails, writes, deps };
}

test('setting a goal also runs the condition as this turn prompt', async () => {
	// A goal whose first turn never runs evaluates nothing: the evaluator
	// judges only what the transcript shows.
	const h = harness();
	const result = await runGoalCommand(parseGoalCommand('/goal tests pass')!, h.deps);

	assert.deepEqual(h.calls, ['set']);
	assert.equal(result.ok, true);
	assert.equal(result.submitPrompt, 'tests pass');
	assert.equal(result.clearComposer, false, 'the normal submit path clears it');
});

test('status reads without writing', async () => {
	const h = harness();
	const result = await runGoalCommand(parseGoalCommand('/goal')!, h.deps);

	assert.deepEqual(h.calls, ['fetch']);
	assert.equal(result.submitPrompt, undefined, 'status must not start a turn');
	assert.equal(result.clearComposer, true);
	assert.match(h.notes[0], /tests pass/);
});

test('clear clears, names what went, and starts nothing', async () => {
	const h = harness();
	const result = await runGoalCommand(parseGoalCommand('/goal stop')!, h.deps);

	// Read before clearing, so the confirmation can name the condition.
	assert.deepEqual(h.calls, ['fetch', 'clear']);
	assert.match(h.notes[0], /tests pass/, 'the confirmation names the condition');
	assert.equal(result.submitPrompt, undefined);
	assert.equal(result.clearComposer, true);
});

test('clearing when nothing is set says so rather than confirming a removal', async () => {
	// Claude Code prints "No goal set" in this case. Reporting a clear that
	// removed nothing would tell the user a goal existed.
	const h = harness({ fetch: async () => null as never });
	const result = await runGoalCommand(parseGoalCommand('/goal clear')!, h.deps);

	assert.equal(result.ok, true);
	assert.doesNotMatch(h.notes[0], /tests pass/);
	assert.match(h.notes[0], /no goal/i);
});

test('a failed read does not leave the goal in place', async () => {
	// The read is a courtesy for the message; the clear is the point. If the
	// read fails the command must still be reported as failed rather than
	// silently leaving an active goal the user asked to remove.
	const h = harness({ fetch: async () => { throw new Error('offline'); } });
	const result = await runGoalCommand(parseGoalCommand('/goal clear')!, h.deps);

	assert.equal(result.ok, false);
	assert.equal(h.fails.length, 1);
});

test('without a runtime it says so instead of sending /goal to the model', async () => {
	// The failure that would matter: the command silently becoming a prompt,
	// so the model is asked to interpret "/goal tests pass" as English.
	const h = harness();
	const result = await runGoalCommand(parseGoalCommand('/goal tests pass')!, {
		...h.deps, runtimeUrl: null,
	});

	assert.deepEqual(h.calls, []);
	assert.equal(result.ok, false);
	assert.equal(result.submitPrompt, undefined);
	assert.equal(h.fails.length, 1);
});

test('a runtime error is reported, and no turn runs on a goal that was not set', async () => {
	const h = harness({ set: async () => { throw new Error('422 condition too long'); } });

	const result = await runGoalCommand(parseGoalCommand('/goal x')!, h.deps);

	assert.equal(result.ok, false);
	assert.equal(result.submitPrompt, undefined, 'never run a turn for a goal that failed to set');
	assert.match(h.fails[0], /422 condition too long/);
});

test('an oversized condition never reaches the runtime', async () => {
	const h = harness();
	const command = parseGoalCommand(`/goal ${'x'.repeat(4001)}`)!;

	const result = await runGoalCommand(command, h.deps);

	assert.deepEqual(h.calls, [], 'caught before the round trip');
	assert.equal(result.ok, false);
	assert.match(h.fails[0], /too long/);
});

test('a set goal carries its limits to the runtime', async () => {
	const h = harness();
	await runGoalCommand(parseGoalCommand('/goal --rounds 40 --tokens 5m tests pass')!, h.deps);

	assert.deepEqual(h.writes, [[
		'http://127.0.0.1:1', 'ws1', 'c1', 'tests pass', { maxRounds: 40, maxTokens: 5_000_000 },
	]]);
});

test('limits with no condition edit the goal already set, and start no turn', async () => {
	const h = harness();
	const result = await runGoalCommand(parseGoalCommand('/goal --rounds 40')!, h.deps);

	// Edited against the goal that was read, so a goal replaced meanwhile is
	// refused by the runtime rather than given limits meant for another.
	assert.deepEqual(h.calls, ['fetch', 'update']);
	assert.deepEqual(h.writes, [[
		'http://127.0.0.1:1', 'ws1', 'c1', 'goal_1', { maxRounds: 40, maxTokens: undefined },
	]]);
	assert.equal(result.ok, true);
	assert.equal(result.clearComposer, true);
	assert.equal(result.submitPrompt, undefined, 'new limits are not a prompt');
	assert.match(h.notes[0], /of 40/, 'the confirmation shows the new cap');
});

test('limits with no goal to apply them to are refused, not dropped', async () => {
	const h = harness({ fetch: async () => null as never });
	const result = await runGoalCommand(parseGoalCommand('/goal --tokens 1m')!, h.deps);

	assert.equal(result.ok, false);
	assert.equal(h.notes.length, 0);
	assert.match(h.fails[0], /no goal/i);
});

test('a limit the runtime refuses is reported', async () => {
	// A finished goal cannot be edited; the runtime says so with a 409.
	const h = harness({
		update: async () => { throw new Error('A finished goal cannot be edited'); },
	});
	const result = await runGoalCommand(parseGoalCommand('/goal --rounds 4')!, h.deps);

	assert.equal(result.ok, false);
	assert.match(h.fails[0], /finished goal/);
});

// ── a new chat ───────────────────────────────────────────────────────────────

test('a new chat keeps the limits typed with its goal', () => {
	assert.deepEqual(newChatGoalFrom(parseGoalCommand('/goal --rounds 40 --tokens 2m tests pass')!), {
		goal: { condition: 'tests pass', maxRounds: 40, maxTokens: 2_000_000 },
	});
	assert.deepEqual(newChatGoalFrom(parseGoalCommand('/goal tests pass')!), {
		goal: { condition: 'tests pass' },
	});
});

test('a new chat says why a /goal it cannot take was refused', () => {
	// An unreadable number used to be reported as "send a message first",
	// which sent people looking for the wrong mistake.
	assert.deepEqual(newChatGoalFrom(parseGoalCommand('/goal --rounds soon tests pass')!), {
		error: '--rounds needs a number, not "soon".',
	});
	assert.match(
		(newChatGoalFrom(parseGoalCommand(`/goal ${'x'.repeat(4001)}`)!) as { error: string }).error,
		/too long/,
	);
	// Status, clear and bare limits all need a goal that exists.
	for (const text of ['/goal', '/goal clear', '/goal --rounds 4']) {
		assert.match(
			(newChatGoalFrom(parseGoalCommand(text)!) as { error: string }).error,
			/send a message first/i,
			text,
		);
	}
});

test('a new chat sets its goal with the limits, and a failure does not stop the message', async () => {
	const sent: unknown[][] = [];
	const set = async (...args: unknown[]) => { sent.push(args); return null; };

	assert.equal(
		await setNewChatGoal('http://rt', 'ws1', 'c9', { condition: ' tests pass ', maxRounds: 40 }, set as never),
		true,
	);
	assert.deepEqual(sent, [[
		'http://rt', 'ws1', 'c9', 'tests pass', { maxRounds: 40, maxTokens: undefined },
	]]);

	const failing = async () => { throw new Error('offline'); };
	assert.equal(
		await setNewChatGoal('http://rt', 'ws1', 'c9', { condition: 'tests pass' }, failing as never),
		false,
	);
});
