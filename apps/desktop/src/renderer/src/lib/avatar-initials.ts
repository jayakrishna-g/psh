/** Two readable characters for single names, or initials for multiword names. */
export function avatarInitials(name: string): string {
  const words = name.normalize("NFC").match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? [];
  if (!words.length) return "?";
  const letters = words.length > 1
    ? [Array.from(words[0]!)[0], Array.from(words.at(-1)!)[0]]
    : Array.from(words[0]!).slice(0, 2);
  return letters.join("").toLocaleUpperCase();
}
