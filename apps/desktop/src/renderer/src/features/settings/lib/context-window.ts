/** Parse a user-entered model context window into a safe positive token count. */
export function parseContextWindowOverride(value: string): number | null {
  const normalized = value.trim();
  if (!/^\d+$/.test(normalized)) return null;
  const tokens = Number(normalized);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
}
