/**
 * `/goal` in the composer, parsed.
 *
 * Kept apart from the composer so the thing with the rules in it can be read
 * and tested without a React tree. The composer calls `parseGoalCommand` on
 * the submitted text and acts on the result; everything it needs to decide is
 * here.
 *
 * The shape follows Claude Code's `/goal`, which is what people will have read
 * about:
 *
 *   /goal <condition>   set the condition and start working toward it
 *   /goal               show what the goal is and how it is going
 *   /goal clear         stop (aliases: stop, off, reset, none, cancel)
 *
 * Setting a goal also submits the condition as the turn's prompt, so the run
 * starts immediately rather than waiting for the user to type something else.
 * That is deliberate: a goal with no first turn evaluates nothing, and the
 * evaluator judges only what the transcript shows.
 */

import { formatElapsed } from './goal-pill-view';

/** Claude Code caps a condition at 4,000 characters; the runtime 422s past it. */
export const GOAL_CONDITION_MAX_LENGTH = 4000;

const CLEAR_ALIASES = new Set(['clear', 'stop', 'off', 'reset', 'none', 'cancel']);

export type GoalBounds = {
	/** How many rounds the run may take. The runtime's default applies when absent. */
	maxRounds?: number;
	/** The spend the run may reach. Absent means the round cap is the only bound. */
	maxTokens?: number;
};

/** A `/goal` typed in a new chat, carried with the chat's first message. */
export type NewChatGoal = { condition: string } & GoalBounds;

export type GoalCommand =
	| ({ kind: 'set'; condition: string } & GoalBounds)
	/** Flags with no condition: new limits for the goal already set. */
	| ({ kind: 'limits' } & GoalBounds)
	| { kind: 'status' }
	| { kind: 'clear' }
	| { kind: 'too-long'; length: number }
	| { kind: 'bad-bound'; flag: string; value: string };

/**
 * `--rounds 40`, `--tokens 5M`, and only before the condition.
 *
 * Leading-only on purpose: a condition is free text and may well contain
 * `--tokens`, and eating that would change what the user asked for. `k`/`m`
 * suffixes and `_` separators because a token budget is written in millions
 * and nobody wants to count zeroes.
 */
const BOUND_FLAG = /^--(rounds|tokens)(?:=|\s+)(\S+)\s*/i;

function parseCount(raw: string): number | null {
	const match = /^(\d+(?:[._]\d+)?)([km])?$/i.exec(raw.replace(/_/g, ''));
	if (!match) return null;
	const scale = match[2]?.toLowerCase() === 'm' ? 1_000_000 : match[2] ? 1_000 : 1;
	const value = Math.round(Number(match[1]) * scale);
	return Number.isFinite(value) && value >= 1 ? value : null;
}

/**
 * The `/goal` command in `text`, or null when it is an ordinary prompt.
 *
 * Only a leading `/goal` counts, and only as a whole word: a prompt that
 * merely mentions `/goal` partway through, or starts with `/goals`, is a
 * prompt. Returning null for those is what keeps this from eating text the
 * user meant to send.
 */
export function parseGoalCommand(text: string): GoalCommand | null {
	const match = /^\/goal(?=$|\s)([\s\S]*)$/.exec(text.trim());
	if (!match) return null;

	let rest = match[1].trim();
	if (!rest) return { kind: 'status' };
	if (CLEAR_ALIASES.has(rest.toLowerCase())) return { kind: 'clear' };

	const bounds: GoalBounds = {};
	for (let flag = BOUND_FLAG.exec(rest); flag; flag = BOUND_FLAG.exec(rest)) {
		const count = parseCount(flag[2]);
		// Refused rather than ignored: a budget the user asked for and did not
		// get is worse than being told the number was unreadable, because the
		// run then goes on spending against a cap they thought they had set.
		if (count === null) return { kind: 'bad-bound', flag: flag[1].toLowerCase(), value: flag[2] };
		if (flag[1].toLowerCase() === 'rounds') bounds.maxRounds = count;
		else bounds.maxTokens = count;
		rest = rest.slice(flag[0].length).trim();
	}

	if (!rest) return { kind: 'limits', ...bounds };
	if (rest.length > GOAL_CONDITION_MAX_LENGTH) {
		return { kind: 'too-long', length: rest.length };
	}
	return { kind: 'set', condition: rest, ...bounds };
}

/**
 * One line describing where a goal has got to.
 *
 * `armed` is reported separately from the phase because they answer different
 * questions: a goal restored from disk is `active` but not armed, and saying
 * "active" alone would claim a run is in progress when nothing is happening.
 */
export type GoalStrings = {
	none: string;
	/** The facts after the condition: duration, turns, spend. */
	facts: (parts: string) => string;
	elapsed: (text: string) => string;
	tokens: (spent: string) => string;
	tokensOfBudget: (spent: string, budget: string) => string;
	met: (objective: string) => string;
	blocked: (reason: string) => string;
	running: (rounds: number, max: number, objective: string) => string;
	paused: (rounds: number, max: number, objective: string) => string;
	idle: (rounds: number, max: number, objective: string) => string;
	reasonSuffix: (reason: string) => string;
};

/** English, for tests and as the fallback when no translator is supplied. */
export const DEFAULT_GOAL_STRINGS: GoalStrings = {
	none: 'No goal set. Use /goal <condition> to set one.',
	facts: (parts) => ` (${parts})`,
	elapsed: (text) => text,
	tokens: (spent) => `${spent} tokens`,
	tokensOfBudget: (spent, budget) => `${spent}/${budget} tokens`,
	met: (objective) => `Goal met: ${objective}`,
	blocked: (reason) => `Goal cannot be met: ${reason}`,
	running: (rounds, max, objective) => `Goal running (round ${rounds} of ${max}): ${objective}`,
	paused: (rounds, max, objective) => `Goal paused (round ${rounds} of ${max}): ${objective}`,
	idle: (rounds, max, objective) =>
		`Goal set, not running (round ${rounds} of ${max}): ${objective}`,
	reasonSuffix: (reason) => ` — ${reason}`,
};

/**
 * The facts Claude Code's `/goal` status reports after the condition: how long
 * it has been running, how many turns were evaluated, and the spend. The turn
 * count is already in the phase line, so this adds the other two.
 */
function statusFacts(goal: {
	elapsed_seconds?: number;
	tokens_spent?: number;
	max_tokens?: number | null;
}, strings: GoalStrings): string {
	const parts: string[] = [];
	if (goal.elapsed_seconds) parts.push(strings.elapsed(formatElapsed(goal.elapsed_seconds)));
	if (goal.tokens_spent || goal.max_tokens) {
		const spent = (goal.tokens_spent ?? 0).toLocaleString('en-US');
		parts.push(
			goal.max_tokens
				? strings.tokensOfBudget(spent, goal.max_tokens.toLocaleString('en-US'))
				: strings.tokens(spent),
		);
	}
	return parts.length ? strings.facts(parts.join(', ')) : '';
}

export function describeGoal(goal: {
	objective: string;
	phase: string;
	rounds: number;
	max_rounds: number;
	armed: boolean;
	blocked_reason?: string | null;
	last_verdict?: { reason: string } | null;
	elapsed_seconds?: number;
	tokens_spent?: number;
	max_tokens?: number | null;
} | null, strings: GoalStrings = DEFAULT_GOAL_STRINGS): string {
	if (!goal) return strings.none;

	// An achieved goal keeps reporting its duration, turn count and spend, the
	// way Claude Code's status does once a goal is no longer active.
	if (goal.phase === 'complete') {
		return strings.met(goal.objective) + statusFacts(goal, strings);
	}
	if (goal.phase === 'blocked') {
		return strings.blocked(goal.blocked_reason ?? goal.objective);
	}
	const line = goal.phase === 'paused'
		? strings.paused(goal.rounds, goal.max_rounds, goal.objective)
		: goal.armed
			? strings.running(goal.rounds, goal.max_rounds, goal.objective)
			: strings.idle(goal.rounds, goal.max_rounds, goal.objective);
	const withFacts = line + statusFacts(goal, strings);
	return goal.last_verdict?.reason
		? withFacts + strings.reasonSuffix(goal.last_verdict.reason)
		: withFacts;
}
