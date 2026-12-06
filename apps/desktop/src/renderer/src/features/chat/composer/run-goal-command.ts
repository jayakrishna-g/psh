/**
 * Performing a parsed `/goal` command.
 *
 * Separate from the composer so the decisions — what to call, what to tell the
 * user, whether the composer clears, whether a turn still runs — can be tested
 * without a React tree or a runtime. The composer supplies the two toasts and
 * the ids; everything else is here.
 */

// `/api`, not the package root: the root barrel re-exports Node-only modules
// (`workspace/discovery` reaches for `node:fs`), and a *value* import of it
// from the renderer pulls those into the browser bundle. Vite then fails the
// build on `"resolve" is not exported by "__vite-browser-external"`. Types may
// come from the root because they erase; functions may not.
import {
	clearChatGoal,
	fetchChatGoal,
	setChatGoal,
	updateChatGoal,
} from 'cairnly-runtime-bindings/api';

import {
	DEFAULT_GOAL_STRINGS,
	GOAL_CONDITION_MAX_LENGTH,
	describeGoal,
	type GoalCommand,
	type GoalStrings,
	type NewChatGoal,
} from './goal-command';

export type GoalMessages = {
	/** Names the condition that was removed, to confirm what was cleared. */
	cleared: (objective: string) => string;
	/** Nothing was active. Distinct from a clear that removed something. */
	nothingToClear: string;
	needsRuntime: string;
	tooLong: (length: number, max: number) => string;
	failed: (reason: string) => string;
	/** `--rounds` or `--tokens` given something that is not a count. */
	badBound: (flag: string, value: string) => string;
	/** `--rounds` or `--tokens` with no condition, and no goal to apply them to. */
	noGoalForLimits: string;
	/** Status, clear or bare limits typed in a chat that has not been sent. */
	needsChat: string;
};

/** English, for tests and as the fallback when no translator is supplied. */
export const DEFAULT_GOAL_MESSAGES: GoalMessages = {
	cleared: (objective) => `Goal cleared: ${objective}`,
	nothingToClear: 'No goal set.',
	needsRuntime: 'Goal mode needs a running Runtime.',
	tooLong: (length, max) => `Goal condition is too long (${length} > ${max}).`,
	failed: (reason) => `Could not update the goal: ${reason}`,
	badBound: (flag, value) => `--${flag} needs a number, not "${value}".`,
	noGoalForLimits: 'No goal to apply that to. Use /goal --rounds N <condition> to set one.',
	needsChat: 'Send a message first, then set a goal with /goal <condition>.',
};

export type GoalCommandDeps = {
	runtimeUrl: string | null | undefined;
	workspaceId: string;
	chatId: string;
	notify: (message: string) => void;
	fail: (message: string) => void;
	strings?: GoalStrings;
	messages?: GoalMessages;
	/** Injectable for tests; defaults to the real runtime calls. */
	api?: GoalApi;
};

export type GoalApi = {
	fetch: typeof fetchChatGoal;
	set: typeof setChatGoal;
	update: typeof updateChatGoal;
	clear: typeof clearChatGoal;
};

const REAL_API: GoalApi = {
	fetch: fetchChatGoal,
	set: setChatGoal,
	update: updateChatGoal,
	clear: clearChatGoal,
};

export type GoalCommandResult = {
	/** Whether the composer should clear its draft. */
	clearComposer: boolean;
	/** What `performEditorSubmit` returns when no turn follows. */
	ok: boolean;
	/**
	 * Set only for `set`: the text to run as this turn's prompt, so the goal
	 * starts working immediately instead of waiting for the next message.
	 */
	submitPrompt?: string;
};

const NOTHING_RAN: GoalCommandResult = { clearComposer: false, ok: false };

function reason(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function runGoalCommand(
	command: GoalCommand,
	deps: GoalCommandDeps,
): Promise<GoalCommandResult> {
	const { runtimeUrl, workspaceId, chatId, notify, fail } = deps;
	const strings = deps.strings ?? DEFAULT_GOAL_STRINGS;
	const messages = deps.messages ?? DEFAULT_GOAL_MESSAGES;
	const api = deps.api ?? REAL_API;
	if (!runtimeUrl) {
		// Without a runtime there is nothing to set a goal on. Say so rather
		// than sending `/goal …` to the model as a prompt, which would look
		// like the command silently did the wrong thing.
		fail(messages.needsRuntime);
		return NOTHING_RAN;
	}

	if (command.kind === 'too-long') {
		fail(messages.tooLong(command.length, GOAL_CONDITION_MAX_LENGTH));
		return NOTHING_RAN;
	}

	if (command.kind === 'bad-bound') {
		fail(messages.badBound(command.flag, command.value));
		return NOTHING_RAN;
	}

	try {
		if (command.kind === 'status') {
			notify(describeGoal(await api.fetch(runtimeUrl, workspaceId, chatId), strings));
			return { clearComposer: true, ok: true };
		}
		if (command.kind === 'limits') {
			// New limits for the goal already set, edited in place so its
			// rounds, spend and timer carry over -- the same edit the pill's
			// dialog makes. With no goal there is nothing to bound, and saying
			// so beats dropping a cap the user believes they set.
			const existing = await api.fetch(runtimeUrl, workspaceId, chatId);
			if (!existing) {
				fail(messages.noGoalForLimits);
				return NOTHING_RAN;
			}
			const goal = await api.update(runtimeUrl, workspaceId, chatId, existing.id, {
				maxRounds: command.maxRounds,
				maxTokens: command.maxTokens,
			});
			notify(describeGoal(goal, strings));
			return { clearComposer: true, ok: true };
		}
		if (command.kind === 'clear') {
			// Read it first, so the confirmation can name what went and so
			// clearing nothing says so instead of claiming a goal was
			// removed. Claude Code prints the condition on a clear, and
			// "No goal set" when there was none.
			const existing = await api.fetch(runtimeUrl, workspaceId, chatId);
			await api.clear(runtimeUrl, workspaceId, chatId);
			notify(existing ? messages.cleared(existing.objective) : messages.nothingToClear);
			return { clearComposer: true, ok: true };
		}
		const goal = await api.set(runtimeUrl, workspaceId, chatId, command.condition, {
			maxRounds: command.maxRounds,
			maxTokens: command.maxTokens,
		});
		notify(describeGoal(goal, strings));
		// The composer is not cleared here: the condition becomes this turn's
		// prompt, and the normal submit path clears it once the runtime
		// accepts the message.
		return { clearComposer: false, ok: true, submitPrompt: command.condition };
	} catch (error) {
		fail(messages.failed(reason(error)));
		return NOTHING_RAN;
	}
}

/**
 * What a `/goal` typed in a chat that has not been sent yet does.
 *
 * Only setting a goal works there: the condition becomes the chat's first
 * message and the goal, with any limits given, travels with it. Everything
 * else needs a goal that exists, or is a mistake in the command, and is
 * refused with the reason.
 */
export function newChatGoalFrom(
	command: GoalCommand,
	messages: GoalMessages = DEFAULT_GOAL_MESSAGES,
): { goal: NewChatGoal } | { error: string } {
	switch (command.kind) {
		case 'set': {
			const { condition, maxRounds, maxTokens } = command;
			return {
				goal: {
					condition,
					...(maxRounds === undefined ? {} : { maxRounds }),
					...(maxTokens === undefined ? {} : { maxTokens }),
				},
			};
		}
		case 'bad-bound':
			return { error: messages.badBound(command.flag, command.value) };
		case 'too-long':
			return { error: messages.tooLong(command.length, GOAL_CONDITION_MAX_LENGTH) };
		default:
			return { error: messages.needsChat };
	}
}

/**
 * Attach a new chat's goal, limits included, before its first turn starts.
 *
 * Resolves whether it was set. A failure is swallowed: the message still
 * goes, and the goal belonged to that one submission, so it ends here rather
 * than waiting anywhere a later chat could pick it up.
 */
export async function setNewChatGoal(
	runtimeUrl: string,
	workspaceId: string,
	chatId: string,
	goal: NewChatGoal,
	set: typeof setChatGoal = setChatGoal,
): Promise<boolean> {
	const condition = goal.condition.trim();
	if (!condition) return false;
	try {
		await set(runtimeUrl, workspaceId, chatId, condition, {
			maxRounds: goal.maxRounds,
			maxTokens: goal.maxTokens,
		});
		return true;
	} catch {
		return false;
	}
}
