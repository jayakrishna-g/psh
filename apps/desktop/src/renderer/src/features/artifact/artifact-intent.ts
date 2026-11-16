/**
 * What a new chat is for when it starts from an artifact: making one of a
 * kind, forking one of the user's own or someone's shared one to change, or
 * editing one in place (to fix it). The Artifacts pages send the user to the
 * New Chat page with the intent in its `artifact` search param; the page
 * shows it by the composer and turns the user's words into the first message
 * (`artifact-chat.ts`).
 *
 * Pure (no React, no aliases) so node:test can import it directly.
 */

import { ARTIFACT_CATEGORY_ORDER, type ArtifactCategory } from './artifact-kinds';

export type ArtifactIntent =
  | { mode: 'create'; category: ArtifactCategory }
  /** One of the user's artifacts: change a copy, the original untouched. */
  | { mode: 'fork'; artifactId: string }
  /** Someone's shared artifact (or the user's own share): change a copy of it. */
  | { mode: 'remix'; shareId: string }
  /** One of the user's artifacts, changed in place. */
  | { mode: 'edit'; artifactId: string };

const ARTIFACT_ID = /^art_[0-9a-f]{10}$/;
const SHARE_ID = /^[A-Za-z0-9_-]{16,64}$/;

/** The intent as the `artifact` search param: `create:posters`, `fork:art_…`, `remix:<share id>`, `edit:art_…`. */
export function artifactIntentParam(intent: ArtifactIntent): string {
  switch (intent.mode) {
    case 'create':
      return `create:${intent.category}`;
    case 'remix':
      return `remix:${intent.shareId}`;
    default:
      return `${intent.mode}:${intent.artifactId}`;
  }
}

/** The intent in an `artifact` search param, or null when it is missing or malformed. */
export function parseArtifactIntent(value: unknown): ArtifactIntent | null {
  if (typeof value !== 'string') return null;
  const split = value.indexOf(':');
  if (split === -1) return null;
  const mode = value.slice(0, split);
  const subject = value.slice(split + 1);
  if (mode === 'create') {
    const category = ARTIFACT_CATEGORY_ORDER.find((candidate) => candidate === subject);
    return category ? { mode, category } : null;
  }
  if (mode === 'remix') return SHARE_ID.test(subject) ? { mode, shareId: subject } : null;
  if (mode === 'fork' || mode === 'edit') return ARTIFACT_ID.test(subject) ? { mode, artifactId: subject } : null;
  return null;
}

/** Whether two intents are the same (so a re-render with an equal one is no change). */
export function sameArtifactIntent(a: ArtifactIntent | null, b: ArtifactIntent | null): boolean {
  return (a ? artifactIntentParam(a) : null) === (b ? artifactIntentParam(b) : null);
}
