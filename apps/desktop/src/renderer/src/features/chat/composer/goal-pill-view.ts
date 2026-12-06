/**
 * What the goal indicator above the composer shows.
 *
 * Pure, and separate from the component, so the thing with the rules in it can
 * be tested without a React tree: which goals are worth showing at all, what
 * the row says, and which of edit/pause/resume/clear apply.
 *
 * The shape follows Claude Code's status-line indicator, which reports the
 * condition, how many turns have gone into it, and what the last check said.
 */

import type { GoalStatus } from 'cairnly-runtime-bindings/types';

/** A goal in one of these phases is finished; the loop will not run again. */
export type GoalTone = 'running' | 'waiting' | 'idle' | 'paused' | 'met' | 'blocked';

export type GoalPillStrings = {
	/** The state, as the strip leads with it: "Goal active", "Goal paused"… */
	status: Record<GoalTone, string>;
	/** The run is parked on an approval and is not progressing. */
	awaitingApproval: string;
	/** The round in progress, out of the cap. */
	rounds: (round: number, max: number) => string;
	/** How many rounds a finished goal took. */
	roundsTaken: (rounds: number) => string;
	tokens: (spent: string) => string;
	tokensOfBudget: (spent: string, budget: string) => string;
};

export const DEFAULT_GOAL_PILL_STRINGS: GoalPillStrings = {
	status: {
		running: 'Goal active',
		waiting: 'Goal waiting',
		idle: 'Goal set',
		paused: 'Goal paused',
		met: 'Goal met',
		blocked: 'Goal blocked',
	},
	awaitingApproval: 'Waiting for your approval',
	rounds: (round, max) => `Round ${round} of ${max}`,
	roundsTaken: (rounds) => `Rounds: ${rounds}`,
	tokens: (spent) => `${spent} tokens`,
	tokensOfBudget: (spent, budget) => `${spent} of ${budget} tokens`,
};

export type GoalPillView = {
	tone: GoalTone;
	/** The state word the row leads with. */
	status: string;
	/** The condition, flattened to one line. */
	objective: string;
	/** Seconds the run has taken, as the runtime reported it. */
	elapsedSeconds: number;
	/** Whether the duration is shown at all. */
	showElapsed: boolean;
	/** Whether it counts up between reads: only while the loop is armed. */
	ticking: boolean;
	/** "Round 4 of 24" while it runs or waits; "Rounds: 3" once finished. */
	rounds: string;
	/** Spend, against the budget when there is one; empty when there is none. */
	tokens: string;
	/** The last verdict's reason, or why a blocked goal cannot be met. */
	reason: string;
	/** Whether the expandable details have anything in them. */
	hasDetails: boolean;
	canEdit: boolean;
	canPause: boolean;
	canResume: boolean;
	canClear: boolean;
};

/**
 * A duration a person reads at a glance: `45s`, `12m`, `1h 20m`.
 *
 * Coarse on purpose. The number is there to answer "how long has this been
 * going", and seconds past the first minute only add noise to a line that
 * updates while you watch it.
 */
export function formatElapsed(seconds: number): string {
	const total = Math.max(0, Math.trunc(seconds));
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Two decimal-grouped digits, so 1234567 reads as 1,234,567. */
function groupDigits(value: number): string {
	return Math.max(0, Math.trunc(value)).toLocaleString('en-US');
}

function toneOf(goal: GoalStatus): GoalTone {
	if (goal.phase === 'complete') return 'met';
	if (goal.phase === 'blocked') return 'blocked';
	if (goal.phase === 'paused') return 'paused';
	// `active` splits three ways, and the distinction is the whole value of
	// this line. A goal restored from disk is active but not armed: the
	// condition is remembered and nothing is running. A goal whose round was
	// deferred is active *and* armed, yet equally not running -- it is waiting
	// on a shell or a subagent, and will not take another turn until that
	// lands. Reporting either as "running" claims the agent is working when it
	// is not, which is the one thing this indicator exists to get right.
	if (!goal.armed) return 'idle';
	return goal.waiting_on_work ? 'waiting' : 'running';
}

/**
 * The indicator for `goal`, or null when there is nothing to show.
 *
 * A met goal is still shown: that is the answer the user was waiting for, and
 * it is the only moment the indicator says the run succeeded. Nothing is shown
 * for an absent goal, which is the ordinary state of most chats.
 */
export function goalPillView(
	goal: GoalStatus | null | undefined,
	strings: GoalPillStrings = DEFAULT_GOAL_PILL_STRINGS,
	/** What the surface knows that the record does not. */
	context: { awaitingApproval?: boolean } = {},
): GoalPillView | null {
	if (!goal) return null;

	// An approval outranks whatever the record last said: the run is stopped
	// on the user, and no round advances -- so no new verdict and no new
	// status line -- until they answer. Saying "Goal active" in that state is
	// how a stalled run comes to look like a working one. It outranks a wait
	// on background work too: that wait ends by itself, this one does not.
	const recorded = toneOf(goal);
	const awaiting = Boolean(context.awaitingApproval)
		&& (recorded === 'running' || recorded === 'waiting');
	const tone = awaiting ? 'waiting' : recorded;
	const finished = tone === 'met' || tone === 'blocked';
	const live = tone === 'running' || tone === 'waiting';
	// `rounds` counts rounds already judged, so the one in progress is the
	// next -- the transcript's dividers and bubbles number them the same way.
	// A finished goal's count is history: "Round 3 of 24" beside "Goal met"
	// would read as though 21 rounds were left undone, so it says how many it
	// took instead.
	const rounds = finished
		? goal.rounds > 0 ? strings.roundsTaken(goal.rounds) : ''
		: strings.rounds(Math.min(goal.rounds + 1, goal.max_rounds), goal.max_rounds);
	const tokens = goal.tokens_spent > 0 || goal.max_tokens
		? goal.max_tokens
			? strings.tokensOfBudget(groupDigits(goal.tokens_spent), groupDigits(goal.max_tokens))
			: strings.tokens(groupDigits(goal.tokens_spent))
		: '';
	// For a blocked goal the useful sentence is why it cannot be met; for any
	// other, the last verdict -- on a running goal it is the instruction the
	// next round was given.
	const reason = (tone === 'blocked'
		? goal.blocked_reason ?? goal.last_verdict?.reason ?? ''
		: goal.last_verdict?.reason ?? '').trim();

	return {
		tone,
		// `waiting` covers two different waits -- on background work, and on
		// the user -- and only the second is worth interrupting someone for,
		// so they do not share a word.
		status: awaiting ? strings.awaitingApproval : strings.status[tone],
		objective: goal.objective.replace(/\s+/g, ' ').trim(),
		elapsedSeconds: Math.max(0, Math.trunc(goal.elapsed_seconds)),
		// Claude Code's status reports the duration for a running goal and an
		// achieved one. A blocked goal's would be the time spent discovering it
		// was impossible, and a record from before the timer has none at all.
		showElapsed: tone !== 'blocked' && (goal.elapsed_seconds > 0 || live),
		ticking: live,
		rounds,
		tokens,
		reason,
		hasDetails: Boolean(rounds || tokens || reason),
		// A finished goal is a result, not something to change; a new one is
		// set with `/goal`.
		canEdit: !finished,
		// Only a goal that is actually looping can be paused. Offering it on
		// an idle goal would suggest something is running.
		canPause: live,
		// Resume covers both states that need arming: the paused goal -- which
		// includes one that ran out of rounds or tokens, since both soft stops
		// pause -- and the goal restored from disk, which is `active` but
		// armed by nothing in this process. A finished goal is terminal.
		canResume: tone === 'paused' || tone === 'idle',
		canClear: true,
	};
}
