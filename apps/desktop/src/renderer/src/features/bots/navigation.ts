export interface BotsSearch {
  bot?: string;
}

export function validateBotsSearch(raw: Record<string, unknown>): BotsSearch {
  return typeof raw.bot === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(raw.bot)
    ? { bot: raw.bot }
    : {};
}
