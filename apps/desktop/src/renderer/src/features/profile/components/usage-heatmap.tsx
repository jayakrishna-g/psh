import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/ui/button';
import { Skeleton } from '@/ui/skeleton';
import { dateKey, formatTokens, parseDate } from '../lib/usage-format';

export type UsageHeatmapDay = { date: string; totalTokens: number };

// Levels 1-4 ramp from cool to warm; level 0 falls back to a theme token.
const HEATMAP_COLORS = ['#164e63', '#0f766e', '#16a34a', '#bef264'];
// Cells fluidly fill the card width (GitHub-style); the left gutter holds the
// weekday labels.
const LABEL_GUTTER = 28;

function heatmapLevel(totalTokens: number, maxTokens: number): number {
  if (totalTokens <= 0 || maxTokens <= 0) return 0;
  const ratio = totalTokens / maxTokens;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

function HeatmapCell({ level, label }: { level: number; label: string }) {
  return (
    <div
      aria-label={label}
      title={label}
      className={
        level === 0
          ? 'h-2.5 w-2.5 rounded-[2px] bg-muted/50 ring-1 ring-border/35'
          : 'h-2.5 w-2.5 rounded-[2px] ring-1 ring-border/35'
      }
      style={level === 0 ? undefined : { backgroundColor: HEATMAP_COLORS[level - 1] }}
    />
  );
}

type HeatmapCellModel = {
  date: string;
  column: number;
  row: number;
  level: number;
  tokens: number;
  future: boolean;
  /** Before `since`: no record of the day either way. */
  untracked: boolean;
};

/**
 * Tokens per day for one calendar year at a time (GitHub-style), stepping
 * back through the years that have any.
 */
export function UsageHeatmap({
  days,
  title,
  subtitle,
  emptyLabel,
  since,
  describeDay,
}: {
  days: UsageHeatmapDay[];
  title: string;
  subtitle: string;
  emptyLabel: string;
  /** The first day the data covers; earlier days read as not recorded rather than idle. */
  since?: string | null;
  /** More about one day, added to its cell's label. */
  describeDay?: (date: string) => string | null;
}) {
  const { t, i18n } = useTranslation('profile');
  const locale = i18n.language;
  // Pinned calendar year; null follows the most recent year with data.
  const [pinnedYear, setPinnedYear] = useState<number | null>(null);

  // Locale-aware month (Jan…Dec) and weekday (Mon/Wed/Fri) labels.
  const monthShort = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(locale, { month: 'short' });
    return Array.from({ length: 12 }, (_, month) => fmt.format(new Date(2021, month, 1)));
  }, [locale]);
  const weekdayLabels = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(locale, { weekday: 'short' });
    // 2021-01-03 is a Sunday, so row r maps to that weekday.
    const label = (row: number) => fmt.format(new Date(2021, 0, 3 + row));
    return ['', label(1), '', label(3), '', label(5), ''];
  }, [locale]);

  const { tokensByDate, maxTokens, years } = useMemo(() => {
    const map = new Map<string, number>();
    let max = 0;
    const yearSet = new Set<number>();
    for (const day of days) {
      map.set(day.date, day.totalTokens);
      max = Math.max(max, day.totalTokens);
      const year = parseDate(day.date).getFullYear();
      if (Number.isFinite(year)) yearSet.add(year);
    }
    return { tokensByDate: map, maxTokens: max, years: Array.from(yearSet).sort((a, b) => b - a) };
  }, [days]);

  const selectedYear = pinnedYear != null && years.includes(pinnedYear) ? pinnedYear : years[0] ?? null;
  const yearIndex = selectedYear == null ? -1 : years.indexOf(selectedYear);

  const { cells, columnCount, monthLabels, yearTokens } = useMemo(() => {
    if (selectedYear == null) {
      return {
        cells: [] as HeatmapCellModel[],
        columnCount: 0,
        monthLabels: [] as Array<{ column: number; label: string }>,
        yearTokens: 0,
      };
    }
    // Lay out the full calendar year as week columns × weekday rows, filling in
    // every day so months without activity still show as empty cells.
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const firstOffset = new Date(selectedYear, 0, 1).getDay();
    const end = new Date(selectedYear, 11, 31);
    const cursor = new Date(selectedYear, 0, 1);
    const built: HeatmapCellModel[] = [];
    const labels: Array<{ column: number; label: string }> = [];
    let lastMonth = -1;
    let total = 0;
    let index = 0;
    while (cursor <= end) {
      const key = dateKey(cursor);
      const tokens = tokensByDate.get(key) ?? 0;
      const position = firstOffset + index;
      const column = Math.floor(position / 7);
      const month = cursor.getMonth();
      if (month !== lastMonth) {
        labels.push({ column, label: monthShort[month]! });
        lastMonth = month;
      }
      total += tokens;
      built.push({
        date: key,
        column,
        row: position % 7,
        level: heatmapLevel(tokens, maxTokens),
        tokens,
        future: cursor > today,
        untracked: Boolean(since) && key < since! && !tokens,
      });
      cursor.setDate(cursor.getDate() + 1);
      index += 1;
    }
    const columns = built.reduce((max, cell) => Math.max(max, cell.column), 0) + 1;
    return { cells: built, columnCount: columns, monthLabels: labels, yearTokens: total };
  }, [selectedYear, tokensByDate, maxTokens, monthShort, since]);

  // Each week is an equal fraction of the row, so the grid fluidly fills the
  // card width (GitHub-style) at any size — squares grow/shrink with the card.
  const gridTemplateColumns = `${LABEL_GUTTER}px repeat(${columnCount}, minmax(0, 1fr))`;

  const cellLabel = (cell: HeatmapCellModel) => {
    if (cell.future) return t('cell_upcoming', { date: cell.date });
    if (cell.untracked) return t('cell_untracked', { date: cell.date });
    const label = t('cell_tokens', { tokens: formatTokens(cell.tokens, locale) ?? '0', date: cell.date });
    const detail = cell.tokens > 0 ? describeDay?.(cell.date) : null;
    return detail ? `${label} · ${detail}` : label;
  };

  return (
    <div className="rounded-lg border border-border/60 bg-card p-4" data-usage-heatmap="">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-foreground">{title}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{subtitle}</p>
        </div>
        {selectedYear != null ? (
          <div className="flex items-center gap-2">
            <span className="text-xs tabular-nums text-muted-foreground">
              {t('year_tokens', { year: selectedYear, tokens: formatTokens(yearTokens, locale) ?? '0' })}
            </span>
            <div className="flex items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                onClick={() => setPinnedYear(years[Math.min(yearIndex + 1, years.length - 1)]!)}
                disabled={yearIndex >= years.length - 1}
                title={t('previous_year')}
                aria-label={t('previous_year')}
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-6 w-6"
                onClick={() => setPinnedYear(years[Math.max(yearIndex - 1, 0)]!)}
                disabled={yearIndex <= 0}
                title={t('next_year')}
                aria-label={t('next_year')}
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {cells.length ? (
        <>
          <div className="grid w-full gap-1" style={{ gridTemplateColumns }}>
            {/* Month labels sit in the first grid row, aligned to their column. */}
            {monthLabels.map((entry) => (
              <span
                key={`${entry.column}-${entry.label}`}
                className="self-end whitespace-nowrap pb-0.5 text-xs leading-none text-muted-foreground"
                style={{ gridColumn: entry.column + 2, gridRow: 1 }}
              >
                {entry.label}
              </span>
            ))}

            {/* Weekday labels down the left edge (Mon/Wed/Fri). */}
            {weekdayLabels.map((label, row) => (
              <span
                key={row}
                className="flex items-center justify-end pr-1 text-xs leading-none text-muted-foreground"
                style={{ gridColumn: 1, gridRow: row + 2 }}
              >
                {label}
              </span>
            ))}

            {cells.map((cell) => (
              <div
                key={cell.date}
                aria-label={cellLabel(cell)}
                title={cellLabel(cell)}
                className={
                  cell.future || cell.untracked
                    ? 'aspect-square w-full rounded-[3px] border border-dashed border-border/40'
                    : cell.level === 0
                      ? 'aspect-square w-full rounded-[3px] bg-muted/50 ring-1 ring-border/35'
                      : 'aspect-square w-full rounded-[3px] ring-1 ring-border/35'
                }
                style={{
                  gridColumn: cell.column + 2,
                  gridRow: cell.row + 2,
                  ...(cell.future || cell.level === 0 ? {} : { backgroundColor: HEATMAP_COLORS[cell.level - 1] }),
                }}
              />
            ))}
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5 text-xs text-muted-foreground">
            <span>{t('legend_less')}</span>
            <HeatmapCell level={0} label={t('legend_no_activity')} />
            {HEATMAP_COLORS.map((_, index) => (
              <HeatmapCell key={index} level={index + 1} label={t('legend_level', { level: index + 1 })} />
            ))}
            <span>{t('legend_more')}</span>
            {[
              ...(cells.some((cell) => cell.untracked) ? [t('legend_untracked')] : []),
              t('legend_upcoming'),
            ].map((label) => (
              <span key={label} className="ml-3 inline-flex items-center gap-1.5">
                <span
                  className="h-2.5 w-2.5 rounded-[2px] border border-dashed border-border/40"
                  aria-hidden="true"
                />
                {label}
              </span>
            ))}
          </div>
        </>
      ) : (
        <div className="flex h-28 items-center justify-center rounded-md border border-dashed border-border/60 text-sm text-muted-foreground">
          {emptyLabel}
        </div>
      )}
    </div>
  );
}

export function UsageHeatmapSkeleton() {
  return (
    <div className="rounded-lg border border-border/60 bg-card p-4">
      <Skeleton className="h-4 w-28" />
      <Skeleton className="mt-2 h-3 w-40" />
      <Skeleton className="mt-4 h-28 w-full" />
    </div>
  );
}
