/**
 * How a public artifact's reactions change on screen: the vote a press means,
 * and the fresh counts replacing the stale ones.
 *
 * Pure (no React, no aliases) so node:test can import it directly.
 */

import type { ArtifactVote, PublicArtifact } from 'cairnly-runtime-bindings/types';

/** What people made of a public artifact: the counts and the user's own vote. */
export const REACTION_FIELDS = ['likes', 'dislikes', 'forks', 'my_vote'] as const;

/** The vote a press on like (1) or dislike (-1) casts: pressing the vote already cast takes it back. */
export function nextVote(current: ArtifactVote | undefined, pressed: 1 | -1): ArtifactVote {
  return current === pressed ? 0 : pressed;
}

/** `item` with the reaction fields of `fresh` when it is that artifact; otherwise as it was. */
export function withReactions<T extends PublicArtifact>(item: T, fresh: PublicArtifact): T {
  if (item.share_id !== fresh.share_id) return item;
  const updated: T = { ...item };
  for (const field of REACTION_FIELDS) Object.assign(updated, { [field]: fresh[field] });
  return updated;
}
