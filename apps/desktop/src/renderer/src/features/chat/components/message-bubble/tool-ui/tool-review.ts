/**
 * Auto-review shown on the tool row it is about.
 *
 * While auto mode checks an action, the call's own row reads "Reviewing"
 * until the action runs, instead of a separate status line popping in and
 * out beneath the reply. The runtime reports a review by tool name only, and
 * a review always finishes before its call executes, so a review belongs to
 * a call of that name that is still waiting: in flight, without a result and
 * not yet running a command. Calls run in the order the model made them, so
 * reviews go to the earliest waiting calls first.
 */

import { createContext, useContext } from 'react';

type ToolCallLike = {
  type: string;
  id?: string;
  name?: string;
  state?: string;
  output?: string;
};

export const NO_TOOL_REVIEWS: ReadonlySet<string> = new Set();

export function toolCallsUnderReview(
  parts: readonly ToolCallLike[],
  /** Active reviews: review id → tool name. */
  reviews: Readonly<Record<string, string>>,
  /** Calls already executing (their command started), so past review. */
  executing: ReadonlySet<string> = NO_TOOL_REVIEWS,
): ReadonlySet<string> {
  const names = Object.values(reviews);
  if (names.length === 0) return NO_TOOL_REVIEWS;
  const waiting = parts.filter((part) =>
    part.type === 'tool_call'
    && part.id !== undefined
    && (part.state === 'started' || part.state === 'running')
    && part.output === undefined
    && !executing.has(part.id));
  const reviewed = new Set<string>();
  for (const name of names) {
    const call = waiting.find((part) => part.name === name && !reviewed.has(part.id!));
    if (call) reviewed.add(call.id!);
  }
  return reviewed.size > 0 ? reviewed : NO_TOOL_REVIEWS;
}

/** Tool call ids under review in the streaming reply; empty everywhere else. */
export const ToolReviewContext = createContext<ReadonlySet<string>>(NO_TOOL_REVIEWS);

export function useToolCallsUnderReview(): ReadonlySet<string> {
  return useContext(ToolReviewContext);
}
