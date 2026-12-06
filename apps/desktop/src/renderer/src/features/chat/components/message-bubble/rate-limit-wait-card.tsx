// React in scope and relative imports: CI runs this card's tests from
// the repo root, where tsx sees neither the @/ alias nor the automatic JSX
// runtime (see model-fallback-card.tsx).
import React, { useEffect, useState } from 'react';
import { HourglassIcon } from 'lucide-react';
import type { RateLimitInfo } from 'cairnly-runtime-bindings/stream-manager';
import { describeRateLimit, formatCountdown, type Translate } from '../../lib/rate-limit-format';
import { ComposerBanner } from '../composer-banner';

function useNow(until: number): number {
  const [now, setNow] = useState(() => Date.now());
  // Ticks once a second until the moment passes; a later moment ticks again.
  const done = now >= until;
  useEffect(() => {
    if (done) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [done]);
  return now;
}

/**
 * The turn is held by a rate limit and continues by itself, on the same
 * model, when it lifts. Says which limit and counts down to that moment.
 */
export function RateLimitWaitCard({
  rateLimit,
  t,
  onStop,
  now: fixedNow,
}: {
  rateLimit: { resumeAt: number; limits: RateLimitInfo[] };
  t: Translate;
  onStop?: () => void;
  /** For rendering at a fixed moment (tests); the card ticks by itself otherwise. */
  now?: number;
}) {
  const ticking = useNow(rateLimit.resumeAt);
  const now = fixedNow ?? ticking;
  const remaining = rateLimit.resumeAt - now;
  const title = remaining > 0
    ? t('rate_limit_wait_title', { time: formatCountdown(remaining) })
    : t('rate_limit_wait_soon');
  const limits = [...rateLimit.limits].sort(
    (a, b) => (a.cooldownUntil ?? Infinity) - (b.cooldownUntil ?? Infinity),
  );
  return (
    <ComposerBanner
      priority="activity"
      icon={<HourglassIcon aria-hidden />}
      title={title}
      data-rate-limit-wait=""
      actions={onStop && (
        <button
          type="button"
          onClick={onStop}
          className="rounded-md border border-border px-2 py-0.5 text-xs hover:bg-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t('stop')}
        </button>
      )}
    >
      {limits.length > 0
        ? limits.map((limit, index) => <div key={index}>{describeRateLimit(limit, t)}</div>)
        : t('rate_limit_wait_generic')}
    </ComposerBanner>
  );
}
