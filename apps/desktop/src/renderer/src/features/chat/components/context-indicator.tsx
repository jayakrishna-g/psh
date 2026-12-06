import React from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { useVisibleOverlay } from '@/ui/overlay-visibility';
import type { ChatContextBreakdown } from 'cairnly-runtime-bindings/api';
import { buildContextBreakdownView } from '../lib/context-breakdown';
import { ContextBreakdownPanel } from './context-breakdown-panel';

type ContextIndicatorProps = {
  /** Tokens used in the latest active context. ``null`` displays an empty ring. */
  tokens: number | null;
  /** Model context-window limit (input tokens). ``null`` shows count-only mode. */
  limit: number | null;
  /** Cumulative token consumption for the whole chat. */
  totalTokens?: number | null;
  /** Cumulative input tokens and the subset served from cache. */
  inputTokens?: number | null;
  cacheReadTokens?: number | null;
  /** Whether the runtime has crossed the compaction threshold. */
  willCompact?: boolean | null;
  /** What fills the context, fetched when the panel opens. */
  breakdown?: ChatContextBreakdown | null;
  /** Controls the panel; omitted, it opens and closes itself. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Compacts the chat now; the panel's button. */
  onCompact?: () => void;
  compactDisabled?: boolean;
};

/**
 * The composer's context-window ring (T3 Code's ContextWindowMeter), muted
 * until the window is over 90% full, then red; the popover gives the figures.
 * When ``limit`` isn't known, the ring stays empty and the popover counts.
 */
export function ContextIndicator({
  tokens,
  limit,
  totalTokens = null,
  inputTokens = null,
  cacheReadTokens = null,
  willCompact = null,
  breakdown = null,
  open,
  onOpenChange,
  onCompact,
  compactDisabled = false,
}: ContextIndicatorProps) {
  const { t } = useTranslation('chat');
  const popover = useVisibleOverlay({ open, onOpenChange });
  if (tokens == null && limit == null && totalTokens == null) return null;
  const contextTokens = tokens ?? 0;
  const pct = limit ? Math.min(1, Math.max(0, contextTokens / limit)) : null;
  const details = getContextIndicatorDetails(contextTokens, limit, pct, totalTokens, t);

  const usedLabel = formatTokensCompact(contextTokens);
  const limitLabel = limit != null ? formatTokensCompact(limit) : null;
  const pctLabel = pct != null ? `${Math.round(pct * 100)}%` : null;
  const hoverLabel = limitLabel
    ? `${usedLabel} / ${limitLabel}${pctLabel ? ` · ${t('context_used_percent', { percent: pctLabel })}` : ''}`
    : usedLabel;
  return (
    <Popover {...popover}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              className={cn(
                'flex size-7 cursor-pointer items-center justify-center rounded-md outline-hidden transition-colors hover:bg-hover focus-visible:ring-1 focus-visible:ring-ring data-popup-open:bg-pressed',
              )}
              aria-label={details.ariaLabel}
            />
          }
        >
          <ContextRing pct={pct} />
        </TooltipTrigger>
        <TooltipContent side="top" className="font-mono tabular-nums">
          {hoverLabel}
        </TooltipContent>
      </Tooltip>
      <PopoverContent side="top" align="end" className="w-80 p-3.5">
        <ContextBreakdownPanel
          t={t}
          view={buildContextBreakdownView(
            breakdown,
            { tokens, window: limit },
            { inputTokens, cachedTokens: cacheReadTokens },
          )}
          totalTokens={totalTokens}
          willCompact={willCompact}
          onCompact={onCompact}
          compactDisabled={compactDisabled}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * T3 Code's context ring (ContextWindowMeter): a 20px track at 24% of the muted
 * text with the used share drawn over it from 12 o'clock in the muted text at
 * 72%, red past 90%. The fill eases to each new value.
 */
function ContextRing({ pct }: { pct: number | null }) {
  const radius = 9.75;
  const circumference = 2 * Math.PI * radius;
  const used = pct ?? 0;
  const color = used > 0.9
    ? 'var(--destructive)'
    : 'color-mix(in oklab, var(--muted-foreground) 72%, transparent)';
  return (
    <span className="relative flex size-5 items-center justify-center">
      <svg viewBox="0 0 24 24" className="absolute inset-0 size-full -rotate-90" aria-hidden="true">
        <circle cx={12} cy={12} r={radius} fill="none" className="stroke-muted-foreground/24" strokeWidth={3} />
        {used > 0 && (
          <circle
            cx={12}
            cy={12}
            r={radius}
            fill="none"
            stroke={color}
            strokeWidth={3}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={circumference * (1 - used)}
            className="transition-[stroke-dashoffset,stroke] duration-500 ease-out motion-reduce:transition-none"
          />
        )}
      </svg>
    </span>
  );
}

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return `${n}`;
}

/** Human-readable token count with one decimal, e.g. 561400 → "561.4k", 1_000_000 → "1.0M". */
function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return `${n}`;
}

export function getContextIndicatorDetails(
  tokens: number,
  limit: number | null,
  pct: number | null = limit ? Math.min(1, Math.max(0, tokens / limit)) : null,
  totalTokens: number | null = null,
  t: (key: string, options?: Record<string, unknown>) => string = defaultContextT,
): {
  shortLabel: string;
  exactLabel: string;
  contextLabel: string | null;
  percentLabel: string | null;
  ariaLabel: string;
} {
  const consumedTokens = totalTokens ?? 0;
  const shortLabel = limit
    ? `${formatTokenCount(tokens)} / ${formatTokenCount(limit)}`
    : formatTokenCount(tokens);
  const exactLabel = t('total_tokens_consumed', { count: consumedTokens.toLocaleString() });
  const contextLabel = limit
    ? t('active_context_with_limit', { tokens: tokens.toLocaleString(), limit: limit.toLocaleString() })
    : t('active_context_no_limit', { tokens: tokens.toLocaleString() });
  const percentLabel = pct != null ? t('context_percent_used', { percent: Math.round(pct * 100) }) : null;
  const ariaLabel = limit
    ? `${t('token_consumption')}: ${exactLabel}; ${t('active_context_lower')}: ${tokens.toLocaleString()} / ${limit.toLocaleString()} ${t('tokens')}${
        percentLabel ? ` (${percentLabel})` : ''
      }`
    : `${t('token_consumption')}: ${exactLabel}${
        contextLabel ? `; ${contextLabel}` : ''
      }`;
  return { shortLabel, exactLabel, contextLabel, percentLabel, ariaLabel };
}

function defaultContextT(key: string, options?: Record<string, unknown>): string {
  const count = String(options?.count ?? '');
  const tokens = String(options?.tokens ?? '');
  const limit = String(options?.limit ?? '');
  const percent = String(options?.percent ?? '');
  const fallback: Record<string, string> = {
    total_tokens_consumed: `${count} total tokens consumed`,
    active_context_with_limit: `Active context: ${tokens} / ${limit} tokens`,
    active_context_no_limit: `Active context: ${tokens} tokens`,
    context_percent_used: `${percent}% of context window used`,
    token_consumption: 'Token consumption',
    active_context_lower: 'active context',
    tokens: 'tokens',
  };
  return fallback[key] ?? key;
}
