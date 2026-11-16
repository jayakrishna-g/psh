import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDownToLineIcon,
  CheckIcon,
  CopyIcon,
  FolderOpenIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  SearchIcon,
  WrapTextIcon,
  XIcon,
} from 'lucide-react';
import { IconButton } from '@/ui/icon-button';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/ui/input-group';
import { SegmentedControl } from '@/ui/segmented-control';
import { Toggle } from '@/ui/toggle';
import { EmptyState } from '@/ui/empty-state';
import { cn } from '@/lib/utils';
import { formatBytes } from '@/lib/format-bytes';
import { abbreviateHomePath } from '@/lib/display-path';
import { showInFileManagerKey } from '@/lib/file-manager';
import { getElectronAPI } from '@/lib/rpc';
import {
  countLogLevels,
  entryText,
  filterLogEntries,
  logTimestampParts,
  parseLogText,
  type LogEntry,
  type LogLevel,
  type LogLevelFilter,
} from '@/features/settings/lib/log-parser';
import { formatCount, formatRelativeTime } from '@/features/settings/lib/runtime-format';

export type LogFileContent = {
  path: string;
  exists: boolean;
  text: string;
  size: number;
  bytesRead: number;
  truncated: boolean;
  modifiedAt?: number;
  error?: string;
};

const ROW_ESTIMATE_PX = 22;
/** How far above the bottom a scroll counts as reading back. */
const FOLLOW_SLACK_PX = 48;
/** Scroll events this soon after a jump to the bottom are the jump settling, not the reader. */
const PROGRAMMATIC_SCROLL_MS = 400;

/**
 * A log file as filterable entries: search, a level floor, newest at the
 * bottom, optionally following the file as it grows.
 */
export function LogViewer({
  content,
  loading,
  error,
  fetching,
  follow,
  canFollow,
  onFollowChange,
  onRefresh,
  className,
}: {
  content: LogFileContent | undefined;
  loading: boolean;
  error: unknown;
  fetching: boolean;
  follow: boolean;
  /** Whether the file can still grow (a rotated copy cannot). */
  canFollow: boolean;
  onFollowChange: (follow: boolean) => void;
  onRefresh: () => void;
  className?: string;
}) {
  const { t, i18n } = useTranslation('settings');
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState<LogLevelFilter>('all');
  const [wrap, setWrap] = useState(true);
  const [copied, setCopied] = useState(false);
  // Entries whose folded lines (stack frames, dumped objects) are open.
  const [unfolded, setUnfolded] = useState<ReadonlySet<number>>(() => new Set());
  // Filtering a large tail per keystroke would make typing lag.
  const deferredQuery = useDeferredValue(query);
  const scrollRef = useRef<HTMLDivElement>(null);
  const jumpedAtRef = useRef(0);

  const entries = useMemo(() => parseLogText(content?.text ?? ''), [content?.text]);
  const counts = useMemo(() => countLogLevels(entries), [entries]);
  const visible = useMemo(
    () => filterLogEntries(entries, { level, query: deferredQuery }),
    [deferredQuery, entries, level],
  );
  const today = useMemo(() => localDate(new Date()), []);
  // Runtime and server logs have no scopes; don't keep an empty column for them.
  const showScope = useMemo(() => entries.some((entry) => entry.scope), [entries]);
  const toggleFolded = useCallback((index: number) => {
    setUnfolded((current) => {
      const next = new Set(current);
      if (!next.delete(index)) next.add(index);
      return next;
    });
  }, []);

  const virtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_ESTIMATE_PX,
    overscan: 24,
    getItemKey: (index) => visible[index]?.index ?? index,
  });

  // Newest last: open at the bottom, and stay there while following.
  const path = content?.path;
  const lastPathRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (visible.length === 0) return;
    const opened = lastPathRef.current !== path;
    lastPathRef.current = path;
    if (opened || follow) {
      jumpedAtRef.current = Date.now();
      virtualizer.scrollToIndex(visible.length - 1, { align: 'end' });
    }
  }, [follow, path, virtualizer, visible]);

  const onScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element || !follow || Date.now() - jumpedAtRef.current < PROGRAMMATIC_SCROLL_MS) return;
    const fromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    // Scrolling up to read stops following; Follow brings it back.
    if (fromBottom > FOLLOW_SLACK_PX) onFollowChange(false);
  }, [follow, onFollowChange]);

  const copyVisible = useCallback(async () => {
    await navigator.clipboard.writeText(visible.map(entryText).join('\n'));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1_500);
  }, [visible]);

  const reveal = useCallback(() => {
    if (path) void getElectronAPI().showItemInFolder(path);
  }, [path]);

  const levelOptions = [
    { value: 'all' as const, label: `${t('log_level_all')} ${formatCount(entries.length, i18n.language)}` },
    { value: 'warn' as const, label: `${t('log_level_warnings')} ${formatCount(counts.warn + counts.error, i18n.language)}` },
    { value: 'error' as const, label: `${t('log_level_errors')} ${formatCount(counts.error, i18n.language)}` },
  ];

  const status = [
    content?.exists ? formatBytes(content.size) : null,
    content?.modifiedAt ? t('log_updated', { when: formatRelativeTime(content.modifiedAt, i18n.language) }) : null,
    content?.truncated ? t('log_showing_tail', { size: formatBytes(content.bytesRead) }) : null,
  ].filter(Boolean).join(' · ');

  return (
    <div className={cn('flex min-h-0 flex-col overflow-hidden rounded-lg border border-border/50 bg-card', className)}>
      <div className="flex flex-wrap items-center gap-2 border-b border-border/50 px-3 py-2">
        <InputGroup className="h-8 w-56 min-w-40 flex-1 sm:flex-none">
          <InputGroupAddon><SearchIcon className="size-3.5" aria-hidden /></InputGroupAddon>
          <InputGroupInput
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('log_filter_placeholder')}
            aria-label={t('log_filter_placeholder')}
            className="h-8 text-xs"
          />
          {query ? (
            <InputGroupAddon align="inline-end">
              <IconButton icon={XIcon} label={t('log_filter_clear')} size="icon-xs" onClick={() => setQuery('')} />
            </InputGroupAddon>
          ) : null}
        </InputGroup>
        <SegmentedControl
          value={level}
          options={levelOptions}
          onValueChange={setLevel}
          ariaLabel={t('log_level_filter')}
          itemClassName="max-w-none tabular-nums"
        />
        <div className="ml-auto flex items-center gap-1">
          {canFollow ? (
            <Toggle
              size="sm"
              variant="toolbar"
              pressed={follow}
              onPressedChange={onFollowChange}
              aria-label={t('log_follow')}
              title={t('log_follow_hint')}
              className="h-7 gap-1.5 px-2 text-xs"
            >
              <ArrowDownToLineIcon size="1em" className={cn(follow && 'animate-pulse')} />
              {t('log_follow')}
            </Toggle>
          ) : null}
          <Toggle
            size="sm"
            variant="toolbar"
            pressed={wrap}
            onPressedChange={setWrap}
            aria-label={t('log_wrap')}
            title={t('log_wrap')}
            className="size-7 min-w-7 p-0"
          >
            <WrapTextIcon size="1em" />
          </Toggle>
          <IconButton
            icon={copied ? CheckIcon : CopyIcon}
            label={t('log_copy_visible')}
            disabled={visible.length === 0}
            onClick={() => void copyVisible()}
          />
          <IconButton
            icon={FolderOpenIcon}
            label={t(showInFileManagerKey(getElectronAPI().platform))}
            disabled={!content?.exists}
            onClick={reveal}
          />
          <IconButton
            icon={RefreshCwIcon}
            label={t('refresh')}
            className={cn(fetching && '[&_svg]:animate-spin')}
            onClick={onRefresh}
          />
        </div>
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border/40 bg-muted/20 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 max-w-full truncate font-mono" title={path}>{path ? abbreviateHomePath(path) : t('checking')}</span>
        {status ? <span className="min-w-0">· {status}</span> : null}
      </div>

      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="relative min-h-0 flex-1 overflow-auto bg-background"
        role="log"
        aria-live="off"
      >
        {loading ? (
          <div className="px-4 py-4 text-xs text-muted-foreground">{t('checking')}</div>
        ) : error || content?.error ? (
          <div className="px-4 py-4 text-xs text-destructive">{errorText(error ?? content?.error)}</div>
        ) : !content?.exists ? (
          <EmptyState icon={ScrollTextIcon} title={t('runtime_log_missing')} description={t('log_missing_hint')} />
        ) : entries.length === 0 ? (
          <EmptyState icon={ScrollTextIcon} title={t('runtime_log_empty')} />
        ) : visible.length === 0 ? (
          <EmptyState icon={SearchIcon} title={t('log_no_matches')} description={t('log_no_matches_hint')} />
        ) : (
          <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((row) => {
              const entry = visible[row.index];
              return (
                <div
                  key={row.key}
                  data-index={row.index}
                  ref={virtualizer.measureElement}
                  className="absolute left-0 top-0 w-full"
                  style={{ transform: `translateY(${row.start}px)` }}
                >
                  <LogRow
                    entry={entry}
                    wrap={wrap}
                    today={today}
                    query={deferredQuery}
                    showScope={showScope}
                    // A search shows every line, so a match is never hidden in a fold.
                    unfolded={Boolean(deferredQuery.trim()) || unfolded.has(entry.index)}
                    onToggleFold={() => toggleFolded(entry.index)}
                  />
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

const LEVEL_TEXT: Record<LogLevel, string> = {
  debug: 'text-muted-foreground/60',
  info: 'text-muted-foreground',
  warn: 'text-warning',
  error: 'text-destructive',
};

const LEVEL_LABEL: Record<LogLevel, string> = {
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARN',
  error: 'ERROR',
};

/** Continuation lines shown before the rest fold away. */
const FOLDED_LINES = 3;

function LogRow({ entry, wrap, today, query, showScope, unfolded, onToggleFold }: {
  entry: LogEntry;
  wrap: boolean;
  today: string | null;
  query: string;
  showScope: boolean;
  unfolded: boolean;
  onToggleFold: () => void;
}) {
  const { t } = useTranslation('settings');
  const parts = logTimestampParts(entry.timestamp);
  const time = parts ? (parts.date === today ? parts.time : `${parts.date.slice(5)} ${parts.time}`) : '';
  const foldable = entry.continuation.length > FOLDED_LINES;
  const lines = foldable && !unfolded ? entry.continuation.slice(0, FOLDED_LINES) : entry.continuation;
  const lineClass = wrap ? 'whitespace-pre-wrap wrap-break-word' : 'truncate whitespace-pre';
  return (
    <div
      className={cn(
        'flex min-w-0 gap-3 border-l-2 px-3 py-0.5 font-mono text-xs leading-5 hover:bg-hover/60',
        entry.level === 'error'
          ? 'border-l-destructive/70 bg-destructive/4'
          : entry.level === 'warn'
            ? 'border-l-warning/60'
            : 'border-l-transparent',
      )}
    >
      <span className="w-28 shrink-0 tabular-nums text-muted-foreground/80" title={entry.timestamp ?? undefined}>
        {time}
      </span>
      <span className={cn('w-12 shrink-0 font-medium', entry.level ? LEVEL_TEXT[entry.level] : 'text-muted-foreground')}>
        {entry.level ? LEVEL_LABEL[entry.level] : ''}
      </span>
      {showScope ? (
        <span className="w-28 shrink-0 truncate text-muted-foreground" title={entry.scope ?? undefined}>
          {entry.scope ?? ''}
        </span>
      ) : null}
      <span className="min-w-0 flex-1">
        <span className={cn('block', lineClass)}>
          <Highlight text={entry.message} query={query} />
        </span>
        {lines.map((line, index) => (
          <span key={index} className={cn('block text-muted-foreground', lineClass)}>
            <Highlight text={line} query={query} />
          </span>
        ))}
        {foldable && !query.trim() ? (
          <button
            type="button"
            className="mt-0.5 rounded px-1 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            onClick={onToggleFold}
          >
            {unfolded
              ? t('log_fold_lines')
              : t('log_more_lines', { count: entry.continuation.length - FOLDED_LINES })}
          </button>
        ) : null}
      </span>
    </div>
  );
}

function Highlight({ text, query }: { text: string; query: string }): ReactNode {
  const needle = query.trim().toLowerCase();
  if (!needle) return text;
  const haystack = text.toLowerCase();
  const pieces: ReactNode[] = [];
  let from = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, from)) {
    if (at > from) pieces.push(text.slice(from, at));
    pieces.push(
      <mark key={at} className="rounded-sm bg-warning/30 text-foreground">{text.slice(at, at + needle.length)}</mark>,
    );
    from = at + needle.length;
  }
  if (from < text.length) pieces.push(text.slice(from));
  return pieces;
}

function localDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
