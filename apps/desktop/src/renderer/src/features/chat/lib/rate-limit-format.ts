// Used by the chat's rate-limit card. Relative
// imports only: CI runs the card's tests from the repo root, without the @/ alias.
import type { RateLimitInfo } from 'cairnly-runtime-bindings/stream-manager';

export type Translate = (key: string, options?: Record<string, unknown>) => string;

/** `m:ss`, or `h:mm:ss` from an hour up. */
export function formatCountdown(milliseconds: number): string {
  const total = Math.max(0, Math.ceil(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}

/**
 * 10_600_000 → "10.6M". One decimal, always: near a limit the difference
 * between used and allowed is the whole point (the app's 128K-style
 * formatter would show "11M / 10M").
 */
export function compactCount(value: number): string {
  for (const [size, suffix] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']] as const) {
    if (value >= size) return `${Number((value / size).toFixed(1))}${suffix}`;
  }
  return value.toLocaleString();
}

function windowKey(limit: RateLimitInfo): string {
  if (limit.rule.startsWith('concurrency') || !limit.window) return 'rate_limit_window_concurrency';
  for (const unit of ['minute', 'hour', 'day']) {
    if (limit.window.endsWith(`_per_${unit}`)) return `rate_limit_window_${unit}`;
  }
  return 'rate_limit_window_other';
}

/** One limit, in the words the provider's own console uses. */
export function describeRateLimit(limit: RateLimitInfo, t: Translate): string {
  const concurrency = limit.rule.startsWith('concurrency');
  const parts = [
    limit.label ? (limit.model ? `${limit.label} (${limit.model})` : limit.label) : limit.model || null,
    t(`rate_limit_rule_${limit.rule}`, { defaultValue: limit.rule }),
    t(windowKey(limit), { defaultValue: limit.window ?? '' }),
  ];
  if (limit.used !== null && limit.limit !== null) {
    const amount = (value: number) => (concurrency ? value.toLocaleString() : compactCount(value));
    parts.push(`${amount(limit.used)} / ${amount(limit.limit)} ${t(concurrency ? 'rate_limit_unit_concurrent' : 'rate_limit_unit_tokens')}`);
  }
  if (limit.promptTokens) {
    parts.push(t('rate_limit_cache_hit', { rate: `${Math.round(((limit.cachedTokens ?? 0) / limit.promptTokens) * 100)}%` }));
  }
  return parts.filter(Boolean).join(' · ');
}
