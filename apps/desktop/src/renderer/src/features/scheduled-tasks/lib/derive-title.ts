/**
 * A readable name for a task whose author did not give it one.
 *
 * The name is not a detail: it is the first column of the list, the heading of
 * the heading of every board card, and the subject of the notification. It was
 * `prompt.slice(0, 60)`, which cuts mid-word — real tasks ended up called
 * "Summarize my open MRs from last week and check if any MRs ha" — so the
 * views were polishing text that arrived broken.
 */

/** Past this a title is doing the detail panel's job. */
const MAX = 60;

export function deriveTitle(prompt: string): string {
  // Only the first non-empty line: a prompt often opens with the ask and then
  // spends ten lines on the format it wants back.
  const firstLine = prompt
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return '';

  // Collapse runs of whitespace, and drop markdown bullet or heading markers
  // so a list-shaped prompt does not produce a title starting with "- ".
  const text = firstLine.replace(/^[-*#>\s]+/, '').replace(/\s+/g, ' ').trim();
  if (!text) return '';

  if (text.length <= MAX) return capitalize(text);

  // A sentence that ends inside the budget is a better title than the budget.
  const sentence = text.slice(0, MAX + 1).match(/^(.*?[.!?])\s/);
  if (sentence && sentence[1].length >= 16) {
    return capitalize(sentence[1].replace(/[.!?]+$/, ''));
  }

  // Otherwise cut on a word boundary, never through a word.
  const clipped = text.slice(0, MAX);
  const lastSpace = clipped.lastIndexOf(' ');
  const body = lastSpace >= 20 ? clipped.slice(0, lastSpace) : clipped;
  // A trailing joining word reads as a sentence that lost its ending.
  return `${capitalize(body.replace(TRAILING_JOINER, ''))}…`;
}

/** Words that cannot end a title: "…and flag if" wants a next clause. */
const TRAILING_JOINER =
  /[\s,;:]+(?:and|or|but|if|the|a|an|to|for|with|of|in|on|at|by|from|that|which|when|while|so|then)$/i;

function capitalize(text: string): string {
  // Only when the opening word is entirely lowercase. Testing the first
  // letter alone turned "iOS build check" into "IOS build check", and the
  // same would happen to eBay, iPhone and every camelCase identifier.
  const firstWord = text.split(' ', 1)[0] ?? '';
  if (!/^[a-z]/.test(text) || /[A-Z]/.test(firstWord)) return text;
  return text[0].toUpperCase() + text.slice(1);
}
