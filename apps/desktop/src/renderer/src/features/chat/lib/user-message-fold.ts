/** T3 Code folds a message taller than this (its `max-h-44`) under "Show full message". */
export const USER_MESSAGE_FOLD_PX = 176;

/** Whether a message of this rendered height starts folded. */
export function foldsUserMessage(height: number): boolean {
  return height > USER_MESSAGE_FOLD_PX;
}
