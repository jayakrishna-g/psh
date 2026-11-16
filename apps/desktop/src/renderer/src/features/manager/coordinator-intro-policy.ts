/** Stored with the onboarding tours, so the first-visit intro survives restarts. */
export const COORDINATOR_INTRO_TOUR_ID = 'space-coordinator-intro';

/**
 * Once the conversation is open, the first visit or a loaded conversation with
 * no messages yet introduces Coordinator.
 */
export function shouldOpenCoordinatorIntro(input: { ready: boolean; seen: boolean | undefined; empty: boolean }): boolean {
  return input.ready && (input.seen === false || input.empty);
}
