import {
  findScratchTokenSpans,
  type ScratchRefPart,
} from 'cairnly-runtime-bindings/scratchpad';

/**
 * Hide canonical tokens only when structured metadata accounts for every
 * matching occurrence. The sidecar deliberately carries no source span, so a
 * token-count mismatch is ambiguous: one occurrence may be user-authored. In
 * that case preserving all literal text is safer than deleting the wrong one.
 */
export function removeStructuredScratchTokens(
  content: string,
  refs: readonly Pick<ScratchRefPart, 'token'>[],
): string {
  if (refs.length === 0) return content;
  let visible = content;
  const structuredCounts = new Map<string, number>();
  for (const { token } of refs) {
    structuredCounts.set(token, (structuredCounts.get(token) ?? 0) + 1);
  }
  for (const [token, structuredCount] of structuredCounts) {
    const spans = findScratchTokenSpans(visible)
      .filter((candidate) => candidate.token === token);
    if (spans.length !== structuredCount) continue;
    for (const span of spans.slice().reverse()) {
      let start = span.start;
      let end = span.end;
      // Composer Scratch nodes insert one trailing ASCII space so typing can
      // continue naturally. Remove only that local separator. If markdown
      // serialization dropped the trailing space and left a token alone at
      // the end of a line, remove that one preceding separator instead.
      if (visible[end] === ' ') {
        end += 1;
      } else if (
        end === visible.length
        && (visible[start - 1] === ' ' || visible[start - 1] === '\n')
      ) {
        start -= 1;
      }
      visible = `${visible.slice(0, start)}${visible.slice(end)}`;
    }
  }
  return visible;
}
