import type { ScratchRefPart } from 'cairnly-runtime-bindings/scratchpad';
import { removeStructuredScratchTokens } from './reference-rendering';

const TITLE_MAX_LENGTH = 60;

/**
 * Derive the optimistic Chat title from user-visible prompt text.
 *
 * Structured Scratchpad tokens are durable transport markers, not user text.
 * Only remove tokens accounted for by the submitted sidecar so manually typed
 * token-looking text keeps its literal meaning.
 */
export function deriveNewChatTitle(
  prompt: string,
  scratchRefs: readonly ScratchRefPart[],
): string | null {
  const visiblePrompt = removeStructuredScratchTokens(prompt, scratchRefs);
  const normalized = visiblePrompt.trim().replace(/\s+/g, ' ');
  return normalized ? normalized.slice(0, TITLE_MAX_LENGTH) : null;
}
