import React from 'react';
import { ChevronRightIcon, TriangleAlertIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import {
  COLLAPSIBLE_HEIGHT_TRANSITION_CLASS,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/ui/collapsible';
import {
  formatContextShare,
  formatContextTokens,
  type ContextBreakdownView,
  type ContextRow,
  type ContextRowId,
} from '../lib/context-breakdown';

type Translate = (key: string, options?: Record<string, unknown>) => string;

// Theme chart colors for what the model reads, greys for what it does not
// choose (instructions it always gets) and for the room that is left.
const SWATCH: Record<ContextRowId, string> = {
  messages: 'bg-chart-1',
  system_tools: 'bg-chart-3',
  mcp_tools: 'bg-chart-2',
  memory: 'bg-chart-4',
  mcp_instructions: 'bg-chart-5',
  system_prompt: 'bg-muted-foreground/70',
  skills: 'bg-muted-foreground/45',
  autocompact_buffer: 'bg-muted-foreground/25',
  free_space: 'border border-muted-foreground/35',
};

/**
 * What fills a chat's context, opened from the composer's context ring: how
 * full it is, then, behind Breakdown, the conversation, the instructions and
 * the tools by source and the room left, the cache, and how far automatic
 * compaction is. The popover hangs above the ring, so an opening section
 * grows it upward; the sections animate their height for that.
 */
export function ContextBreakdownPanel({
  t,
  view,
  totalTokens,
  willCompact = null,
  onCompact,
  compactDisabled = false,
  defaultBreakdownOpen = false,
}: {
  t: Translate;
  view: ContextBreakdownView;
  /** Tokens the whole chat has used. */
  totalTokens: number | null;
  /** The ring's live flag, for when the auto-compact point is not known yet. */
  willCompact?: boolean | null;
  onCompact?: () => void;
  compactDisabled?: boolean;
  /** Whether Breakdown starts open; it starts closed in the composer. */
  defaultBreakdownOpen?: boolean;
}) {
  const usedLabel = view.window
    ? `${formatContextTokens(view.usedTokens)} / ${formatContextTokens(view.window)}`
    : formatContextTokens(view.usedTokens);

  return (
    <div className="space-y-3 text-xs" data-context-breakdown>
      <div className="space-y-2">
        <div className="text-sm font-medium text-popover-foreground">{t('context_title')}</div>
        <div className="flex items-baseline justify-between gap-4">
          <span className="text-sm text-popover-foreground">
            {view.usedShare != null
              ? t('context_used_percent', { percent: `${Math.round(view.usedShare * 100)}%` })
              : t('context_window')}
          </span>
          <span className="font-mono tabular-nums text-muted-foreground">{usedLabel}</span>
        </div>
        {view.window ? <UsageBar view={view} /> : null}
      </div>

      <Collapsible defaultOpen={defaultBreakdownOpen}>
        <CollapsibleTrigger className="group/breakdown flex w-full items-center gap-2 rounded-sm py-0.5 text-left text-popover-foreground outline-none hover:text-popover-foreground/80 focus-visible:ring-1 focus-visible:ring-ring">
          <ChevronRightIcon
            className="size-3.5 transition-transform duration-200 group-data-panel-open/breakdown:rotate-90 motion-reduce:transition-none"
            aria-hidden
          />
          <span className="flex-1 font-medium">{t('context_breakdown')}</span>
        </CollapsibleTrigger>

        <CollapsibleContent className={COLLAPSIBLE_HEIGHT_TRANSITION_CLASS}>
          <div className="space-y-3 pt-2">
            {/* The provider counts only whole requests: each part here is our
                estimate, scaled so the parts add up to its count. */}
            <p role="note" className="flex items-start gap-1.5 text-warning" data-context-estimate-note>
              <TriangleAlertIcon className="mt-px size-3.5 shrink-0" aria-hidden />
              <span>{t('context_estimated_warning')}</span>
            </p>

            <ul className="space-y-1.5" aria-label={t('context_breakdown')}>
              {view.rows.map((row) => (
                <BreakdownRow key={row.id} row={row} label={t(`context_category_${row.id}`)} />
              ))}
              {view.reserveRows.map((row) => (
                <BreakdownRow key={row.id} row={row} label={t(`context_${row.id}`)} muted />
              ))}
            </ul>

            {!view.measured ? (
              <p className="text-muted-foreground">{t('context_not_measured')}</p>
            ) : null}

            {view.mcpServers.length > 0 ? (
              <Collapsible>
                <CollapsibleTrigger className="group/mcp flex w-full items-center gap-2 rounded-sm py-0.5 text-left text-muted-foreground outline-none hover:text-popover-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset">
                  <ChevronRightIcon
                    className="size-3.5 transition-transform duration-200 group-data-panel-open/mcp:rotate-90 motion-reduce:transition-none"
                    aria-hidden
                  />
                  <span className="flex-1">{t('context_category_mcp_tools')}</span>
                  <span className="font-mono tabular-nums">{view.mcpToolCount}</span>
                </CollapsibleTrigger>
                <CollapsibleContent className={COLLAPSIBLE_HEIGHT_TRANSITION_CLASS}>
                  <ul className="space-y-1 pt-1 pl-5.5">
                    {view.mcpServers.map((server) => (
                      <li key={server.server} className="flex items-center gap-3">
                        <span className="min-w-0 flex-1 truncate text-popover-foreground">{server.server}</span>
                        <span className="text-muted-foreground">{t('context_server_tools', { count: server.tools })}</span>
                        <span className="w-12 text-right font-mono tabular-nums text-muted-foreground">
                          {formatContextTokens(server.tokens)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </CollapsibleContent>
              </Collapsible>
            ) : null}
          </div>
        </CollapsibleContent>
      </Collapsible>

      {view.cacheRows.length > 0 ? (
        <ul className="space-y-1.5 border-t border-border/60 pt-3">
          {view.cacheRows.map((row) => (
            <li
              key={row.id}
              className="flex items-center gap-2.5"
              data-cache-row={row.id}
              title={t('context_cached_of', {
                cached: row.cached.toLocaleString(),
                input: row.input.toLocaleString(),
              })}
            >
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{t(`context_cached_${row.id}`)}</span>
              <span className="font-mono tabular-nums text-muted-foreground">{formatContextTokens(row.cached)}</span>
              <span className="w-12 text-right font-mono tabular-nums text-popover-foreground">
                {formatContextShare(row.share)}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex items-center justify-between gap-3 border-t border-border/60 pt-3">
        <span className="min-w-0 truncate text-muted-foreground">
          {view.untilAutoCompact == null
            ? t(willCompact ? 'compacting_soon' : 'auto_compacts_when_full')
            : view.untilAutoCompact > 0
              ? t('context_until_autocompact', { tokens: formatContextTokens(view.untilAutoCompact) })
              : t('compacting_soon')}
        </span>
        {onCompact ? (
          <Button variant="outline" size="xs" disabled={compactDisabled} onClick={onCompact}>
            {t('context_compact_session')}
          </Button>
        ) : null}
      </div>

      {totalTokens != null ? (
        <p className="text-muted-foreground/80">
          {t('context_chat_usage', { tokens: formatContextTokens(totalTokens) })}
        </p>
      ) : null}
    </div>
  );
}

function UsageBar({ view }: { view: ContextBreakdownView }) {
  const buffer = view.reserveRows.find((row) => row.id === 'autocompact_buffer');
  return (
    <div className="flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-muted-foreground/15" aria-hidden="true">
      {view.rows.map((row) => (row.share ? (
        <div key={row.id} className={cn('h-full shrink-0', SWATCH[row.id])} style={{ width: `${row.share * 100}%` }} />
      ) : null))}
      {buffer?.share ? (
        <div className={cn('ml-auto h-full shrink-0', SWATCH.autocompact_buffer)} style={{ width: `${buffer.share * 100}%` }} />
      ) : null}
    </div>
  );
}

function BreakdownRow({ row, label, muted = false }: { row: ContextRow; label: string; muted?: boolean }) {
  return (
    <li className="flex items-center gap-2.5" data-context-row={row.id}>
      <span className={cn('size-2.5 shrink-0 rounded-[3px]', SWATCH[row.id])} aria-hidden="true" />
      <span className={cn('min-w-0 flex-1 truncate', muted ? 'text-muted-foreground' : 'text-popover-foreground')}>
        {label}
      </span>
      <span className="font-mono tabular-nums text-muted-foreground">{formatContextTokens(row.tokens)}</span>
      <span className="w-12 text-right font-mono tabular-nums text-popover-foreground">
        {formatContextShare(row.share)}
      </span>
    </li>
  );
}
