export function normalizeSubmittedPrompt(rawValue: string): string | null {
  const submitted = rawValue.trim();
  return submitted ? submitted : null;
}
