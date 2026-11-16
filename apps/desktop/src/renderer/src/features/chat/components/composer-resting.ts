/**
 * T3 Code's resting composer: one row, the prompt beside its actions, without
 * the mode and model row. T3 shows it when the reader scrolls up; chats
 * outside a git repository have no git island under the composer, so there it
 * is the composer's only look.
 */
export function shouldRestComposer(input: {
  resting: boolean;
  /** The full-height editor the reader opened. */
  expanded: boolean;
  /** Files or a conversation dragged over the composer. */
  dropping: boolean;
}): boolean {
  return input.resting && !input.expanded && !input.dropping;
}
