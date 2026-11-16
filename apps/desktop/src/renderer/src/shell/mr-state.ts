/**
 * The MR states a sidebar row's badge draws, as T3's pull request badge, and
 * `linked`: an MR the chat was started on whose state this device has not read.
 */
export type MrState = 'open' | 'draft' | 'merged' | 'closed' | 'linked';

/** A GitLab MR's state and draft flag as one of those. */
export function mrState(state: string | undefined, draft: boolean | undefined): MrState {
  if (state === 'merged') return 'merged';
  if (state === 'closed' || state === 'locked') return 'closed';
  return draft ? 'draft' : 'open';
}
