import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import type { HarnessDescriptor } from 'cairnly-runtime-bindings/types';

/** Who carries a plan out unless the user picks another: its writer, while that agent can run. */
export function defaultPlanHarness(
  writer: string | null | undefined,
  current: string,
  harnesses: readonly HarnessDescriptor[],
): string {
  return harnesses.some(harness => harness.id === writer && harness.available) ? writer! : current;
}

/**
 * Returns the live review state of the latest plan in a hydrated transcript.
 * `null` means the transcript has no plan state to override the durable
 * `ChatSummary.pending_plan_slug` value.
 */
export function planReviewStateFromMessages(
  messages: readonly StructuredMessage[] | undefined,
): boolean | null {
  if (!messages) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'plan') return message.plan?.isActive === true;
  }
  return null;
}

export function resolvePlanReady(
  messages: readonly StructuredMessage[] | undefined,
  pendingPlanSlug: string | null | undefined,
): boolean {
  return resolvePlanReadyState(
    planReviewStateFromMessages(messages),
    pendingPlanSlug,
  );
}

export function resolvePlanReadyState(
  liveReviewState: boolean | null | undefined,
  pendingPlanSlug: string | null | undefined,
): boolean {
  return liveReviewState ?? Boolean(pendingPlanSlug);
}
