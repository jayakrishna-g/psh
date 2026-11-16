/**
 * Number keys answer an agent question: 1 picks the first option, up to 9.
 * Pure, so the question sheet's keyboard rules are testable on their own.
 */

type OptionKeyEvent = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'isComposing' | 'repeat'>;

/** The option index a key picks, or null for any other key or a chord. */
export function optionIndexForKey(event: OptionKeyEvent): number | null {
  if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing || event.repeat) return null;
  return /^[1-9]$/.test(event.key) ? Number(event.key) - 1 : null;
}

/** A multi-select answer with `option` toggled: added if absent, else removed. */
export function toggledAnswer(answer: string | string[] | null, option: string): string[] {
  const selected = Array.isArray(answer) ? answer : [];
  return selected.includes(option)
    ? selected.filter((value) => value !== option)
    : [...selected, option];
}
