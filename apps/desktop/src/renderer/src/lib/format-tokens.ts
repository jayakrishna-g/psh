/**
 * Human-readable token/context count, e.g. 128000 → "128K", 1048576 → "1M".
 * Returns null for missing/invalid values; callers substitute their own
 * placeholder (e.g. "—") as needed.
 */
export function formatTokenCount(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${Number(millions.toFixed(millions < 10 ? 1 : 0))}M`;
  }
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return value.toLocaleString();
}
