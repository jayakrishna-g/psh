import type { PendingInteraction } from '@/lib/desktop-stream-manager';

export const ASK_USER_QUESTION_TOOL_NAME = 'ask_user_question';

/**
 * True when every call in an approval request is an agent question. Those
 * resolve through their own answer buttons instead of Allow/Deny, and read as
 * "waiting for your answer" rather than "needs approval".
 */
export function isQuestionOnlyApproval(
  calls: ReadonlyArray<{ tool_name: string }> | null | undefined,
): boolean {
  return Boolean(calls?.length) && calls!.every((call) => call.tool_name === ASK_USER_QUESTION_TOOL_NAME);
}

/**
 * What an approval-kind suspension waits on: a permission decision or answers
 * to the agent's questions. Other pending kinds render in the chat only and
 * are deliberately not attention categories.
 */
export type PendingInteractionNeed = 'approval' | 'answer';

/** The parts of a pending interaction that say what it waits on. */
export type PendingInteractionShape = {
  kind: PendingInteraction['kind'];
  tool_calls?: ReadonlyArray<{ tool_name: string }>;
};

export function pendingInteractionNeed(
  pending: PendingInteractionShape | null | undefined,
): PendingInteractionNeed | null {
  if (pending?.kind !== 'approval') return null;
  return isQuestionOnlyApproval(pending.tool_calls) ? 'answer' : 'approval';
}
