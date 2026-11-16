/** A `YYYY-MM-DD` day as local midnight; anything else as `Date` reads it. */
export function parseDate(value: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match) {
    return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  }
  return new Date(value);
}

/** The local day of `date` as `YYYY-MM-DD`. */
export function dateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// Compact, human-readable token counts: 13757 -> "13.8K", 2_400_000 -> "2.4M".
export function formatTokens(value: number | null | undefined, locale: string): string | null {
  if (value == null) return null;
  return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}
