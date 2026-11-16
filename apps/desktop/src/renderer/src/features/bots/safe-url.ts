/** Bot reply links are external web navigation, never OS schemes or file paths. */
export function safeWebUrl(value: unknown): string | undefined {
  const href = typeof value === "string" ? value : "";
  if (!href || href.length > 4096 || Array.from(href).some((character) => character.charCodeAt(0) <= 32))
    return undefined;
  try {
    const url = new URL(href);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
      ? href
      : undefined;
  } catch {
    return undefined;
  }
}
