export type ChatNotificationCategory =
  | 'approval.required'
  | 'question.pending'
  | 'streaming'
  | 'plan.ready'
  | 'turn.completed';

type ChatNotificationState = {
  needsApproval: boolean;
  /**
   * The pending approval only asks the agent's questions (ask_user_question).
   * Still an approval-kind interaction; it just reads as "waiting for your
   * answer" instead of a permission prompt.
   */
  needsAnswer?: boolean;
  isStreaming: boolean;
  planReady: boolean;
  hasUnreadCompletion: boolean;
  isFocused: boolean;
};

/**
 * One precedence for every surface that shows chat attention (sidebar dots,
 * chat tabs, hover cards, the new-chat inbox): blocked-on-you states first,
 * then live work, then unseen replies. The focused chat never shows "unseen".
 */
export function resolveChatNotificationCategory({
  needsApproval,
  needsAnswer = false,
  isStreaming,
  planReady,
  hasUnreadCompletion,
  isFocused,
}: ChatNotificationState): ChatNotificationCategory | null {
  if (needsApproval) return needsAnswer ? 'question.pending' : 'approval.required';
  if (isStreaming) return 'streaming';
  if (planReady) return 'plan.ready';
  if (isFocused) return null;
  return hasUnreadCompletion ? 'turn.completed' : null;
}

/** Categories waiting on the user rather than merely informative. */
export function isAttentionCategory(category: ChatNotificationCategory | null): boolean {
  return category === 'approval.required'
    || category === 'question.pending'
    || category === 'plan.ready';
}
