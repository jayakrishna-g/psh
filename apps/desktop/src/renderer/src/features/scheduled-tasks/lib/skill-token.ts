/**
 * The `/skill` typeahead's parser and matcher.
 *
 * Pure, and in their own module so they can be tested without rendering the
 * field: the component reaches the host-state provider through the skills
 * hook, and that provider reads `window` as it loads.
 */

import type { SkillInfo } from 'cairnly-runtime-bindings/types';

export const MAX_SUGGESTIONS = 8;

/**
 * The `/token` being typed at the caret, if any.
 *
 * The slash must open a word (start of text or after whitespace) so that paths
 * like `C:/Users` or `and/or` never arm the menu, and the token must not have
 * been closed by whitespace.
 */
export function activeSkillQuery(
  text: string,
  caret: number,
): { start: number; query: string } | null {
  const upto = text.slice(0, caret);
  const slash = upto.lastIndexOf('/');
  if (slash === -1) return null;
  if (slash > 0 && !/\s/.test(upto[slash - 1]!)) return null;
  const query = upto.slice(slash + 1);
  if (/\s/.test(query)) return null;
  return { start: slash, query };
}

/** Skills whose name or description matches the typed token, best-effort ordered. */
export function filterSkills(
  skills: SkillInfo[],
  query: string,
  limit = MAX_SUGGESTIONS,
): SkillInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return skills.slice(0, limit);
  const named = skills.filter((s) => s.name.toLowerCase().includes(q));
  // Name matches first: someone typing `/rep` wants `report`, not every skill
  // that merely mentions reporting.
  const described = skills.filter(
    (s) => !s.name.toLowerCase().includes(q) && s.description.toLowerCase().includes(q),
  );
  return [...named, ...described].slice(0, limit);
}
