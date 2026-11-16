import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowUpRight,
  Circle,
  CircleArrowRight,
  CircleCheck,
  CircleSlash,
  File,
  Folder,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { CodeSurface } from '@/ui/code-surface';
import { workspaceDisplayPath } from '@/lib/display-path';
import { useChatSession } from '@/features/chat/providers/chat-session-context';
import { canOpenWorkspacePath, routeChatLink } from '../link-actions';
import { foldUnchanged, toolCallDiff, type DiffRow, type ToolCallDiff } from './line-diff';
import {
  parseArgsObject,
  parseReadOutput,
  parseSearchResult,
  parseTodosArg,
  parseWebFetchResult,
  parseWebSearchResults,
  splitPath,
  toolOutputLooksFailed,
  urlHost,
  type TodoItemView,
  type ToolKind,
  type ToolResultSummary,
  type WebPageView,
  type WebResultView,
} from './tool-kind';

/** Rows a long diff or file excerpt shows before "Show all". */
const COLLAPSED_ROW_LIMIT = 80;
/** Hard cap on rendered rows, even after "Show all". */
const MAX_RENDERED_ROWS = 2_000;

type ToolCallDetailsProps = {
  kind: ToolKind;
  name: string;
  args: string;
  output?: string;
  isError?: boolean;
  /** Pretty-printed args, computed by the panel only while it is open. */
  formattedArgs?: string;
  /** Pretty-printed, truncated output, computed only while open. */
  formattedOutput?: string;
};

/**
 * The expanded body of a tool row. Tools with a natural shape get a view of
 * it — a diff for edits, the excerpt for reads, the hits for searches, the
 * list for todos — and everything else shows its arguments and result. A
 * view whose parser doesn't recognise the payload falls back to raw output.
 * Mounted only while the row is open.
 */
export function ToolCallDetails(props: ToolCallDetailsProps) {
  const { kind, name, args, output, isError, formattedOutput } = props;
  const failed = Boolean(isError) || toolOutputLooksFailed(kind, output);
  const specific = renderSpecificView(kind, name, args, output, failed);
  return (
    <div className="flex max-w-3xl flex-col gap-2 pb-1.5 pl-5 pt-0.5 text-xs">
      {specific ? (
        <>
          {specific}
          {failed && formattedOutput !== undefined && <ResultBlock output={formattedOutput} failed />}
        </>
      ) : (
        <GenericDetails {...props} isError={failed} />
      )}
    </div>
  );
}

function renderSpecificView(
  kind: ToolKind,
  name: string,
  args: string,
  output: string | undefined,
  failed: boolean,
): ReactNode {
  // An edit that failed still shows what it tried to change, above the error.
  if (kind === 'edit' || kind === 'write') {
    const diff = toolCallDiff(name, args);
    return diff && diff.lines.length > 0 ? <ToolDiffView diff={diff} /> : null;
  }
  if (failed) return null;
  switch (kind) {
    case 'read':
      return output ? <FileExcerpt output={output} /> : null;
    case 'grep':
    case 'glob':
    case 'list': {
      const summary = parseSearchResult(kind, output);
      return summary ? <SearchResults summary={summary} /> : null;
    }
    case 'web-search': {
      const results = parseWebSearchResults(output);
      return results ? <WebResults results={results} /> : null;
    }
    case 'web-fetch': {
      const page = parseWebFetchResult(output);
      return page ? <WebPage page={page} /> : null;
    }
    case 'todo': {
      const todos = parseTodosArg(args);
      return todos ? <TodoChecklist items={todos} /> : null;
    }
    default:
      return null;
  }
}

function SectionLabel({ children, tone = 'muted' }: { children: ReactNode; tone?: 'muted' | 'destructive' }) {
  return (
    <div
      className={cn(
        'mb-0.5 text-2xs font-medium uppercase tracking-wide',
        tone === 'destructive' ? 'text-destructive/75' : 'text-muted-foreground/55',
      )}
    >
      {children}
    </div>
  );
}

function ShowAllButton({ total, expanded, onToggle }: { total: number; expanded: boolean; onToggle: () => void }) {
  const { t } = useTranslation('chat');
  return (
    <button
      type="button"
      onClick={onToggle}
      className="w-full border-t border-border/50 px-3 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
    >
      {expanded ? t('tool_show_less') : t('tool_show_all_lines', { count: total })}
    </button>
  );
}

// ── Edits ────────────────────────────────────────────────────────────────────

/** An edit's line diff, folded around its changes; also previews edits awaiting approval. */
export function ToolDiffView({ diff }: { diff: ToolCallDiff }) {
  const { t } = useTranslation('chat');
  const rows = useMemo(() => foldUnchanged(diff.lines), [diff.lines]);
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? rows.slice(0, MAX_RENDERED_ROWS) : rows.slice(0, COLLAPSED_ROW_LIMIT);
  const showNumbers = diff.lines.some((line) => line.newNumber !== undefined);
  return (
    <CodeSurface>
      {diff.replacedRange && (
        <div className="border-b border-border/50 px-3 py-1 text-muted-foreground">
          {t('tool_diff_replaced_lines', diff.replacedRange)}
        </div>
      )}
      <div className="max-h-80 overflow-auto py-1">
        <div className="terminal-text inline-block min-w-full font-mono text-xs leading-5">
          {visible.map((row, index) => (
            <DiffRowView key={index} row={row} showNumbers={showNumbers} />
          ))}
        </div>
      </div>
      {rows.length > COLLAPSED_ROW_LIMIT && (
        <ShowAllButton total={diff.lines.length} expanded={expanded} onToggle={() => setExpanded((value) => !value)} />
      )}
    </CodeSurface>
  );
}

function DiffRowView({ row, showNumbers }: { row: DiffRow; showNumbers: boolean }) {
  const { t } = useTranslation('chat');
  if (row.kind === 'fold') {
    return (
      <div className="select-none px-3 py-0.5 text-muted-foreground/60">
        ⋯ {t('tool_diff_unchanged', { count: row.count })}
      </div>
    );
  }
  const marker = row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ' ';
  return (
    <div
      data-diff-line={row.kind}
      className={cn(
        'flex whitespace-pre pr-3',
        row.kind === 'added' && 'bg-success/10',
        row.kind === 'removed' && 'bg-destructive/10',
        row.kind === 'context' && 'text-muted-foreground',
      )}
    >
      {showNumbers && (
        <span className="w-10 shrink-0 select-none pr-2 text-right text-muted-foreground/45">
          {row.newNumber ?? ''}
        </span>
      )}
      <span
        className={cn(
          'w-5 shrink-0 select-none text-center',
          row.kind === 'added' && 'text-success',
          row.kind === 'removed' && 'text-destructive',
        )}
      >
        {marker}
      </span>
      <span>{row.text || ' '}</span>
    </div>
  );
}

// ── Reads ────────────────────────────────────────────────────────────────────

function FileExcerpt({ output }: { output: string }) {
  const lines = useMemo(() => parseReadOutput(output), [output]);
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? lines.slice(0, MAX_RENDERED_ROWS) : lines.slice(0, COLLAPSED_ROW_LIMIT);
  const numbered = lines.some((line) => line.number !== null);
  return (
    <CodeSurface>
      <div className="max-h-80 overflow-auto py-1">
        <div className="terminal-text inline-block min-w-full font-mono text-xs leading-5">
          {visible.map((line, index) => (
            <div key={index} className="flex whitespace-pre pr-3">
              {numbered && (
                <span className="w-12 shrink-0 select-none pr-3 text-right text-muted-foreground/45">
                  {line.number ?? ''}
                </span>
              )}
              <span className={cn(!numbered && 'pl-3', 'text-foreground/80')}>{line.text || ' '}</span>
            </div>
          ))}
        </div>
      </div>
      {lines.length > COLLAPSED_ROW_LIMIT && (
        <ShowAllButton total={lines.length} expanded={expanded} onToggle={() => setExpanded((value) => !value)} />
      )}
    </CodeSurface>
  );
}

// ── Searches ─────────────────────────────────────────────────────────────────

function SearchResults({ summary }: { summary: ToolResultSummary }) {
  const { t } = useTranslation('chat');
  const session = useChatSession();
  if (summary.total === 0) {
    return <div className="text-muted-foreground">{t('tool_no_results')}</div>;
  }
  if (summary.entries.length === 0) {
    return <div className="text-muted-foreground">{t(`tool_count_${summary.unit}`, { count: summary.total })}</div>;
  }
  const more = summary.total - summary.entries.length;
  return (
    <CodeSurface>
      <ul className="max-h-72 overflow-auto py-1">
        {summary.entries.map((entry, index) => {
          const { dir, base } = splitPath(workspaceDisplayPath(entry.path, session?.workspaceRoot));
          const openable = !entry.isDirectory && canOpenWorkspacePath(entry.path, session);
          const content = (
            <>
              {entry.isDirectory
                ? <Folder aria-hidden className="size-3.5 shrink-0 text-muted-foreground/60" />
                : <File aria-hidden className="size-3.5 shrink-0 text-muted-foreground/60" />}
              <span className="shrink-0 text-foreground/85">{base || entry.path}</span>
              {entry.line !== undefined && (
                <span className="shrink-0 font-mono text-muted-foreground/70">:{entry.line}</span>
              )}
              {entry.text
                ? <span className="terminal-text min-w-0 truncate font-mono text-muted-foreground">{entry.text.trim()}</span>
                : dir && <span className="min-w-0 truncate text-muted-foreground/55">{dir}</span>}
            </>
          );
          return (
            <li key={`${entry.path}:${entry.line ?? index}`}>
              {openable ? (
                <button
                  type="button"
                  title={entry.path}
                  onClick={(event) => routeChatLink(entry.path, event, session)}
                  className="flex w-full min-w-0 items-center gap-2 px-3 py-0.5 text-left transition-colors hover:bg-hover"
                >
                  {content}
                </button>
              ) : (
                <div title={entry.path} className="flex min-w-0 items-center gap-2 px-3 py-0.5">
                  {content}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {more > 0 && (
        <div className="border-t border-border/50 px-3 py-1 text-muted-foreground">
          {t('tool_more_results', { count: more })}
        </div>
      )}
    </CodeSurface>
  );
}

// ── Web ──────────────────────────────────────────────────────────────────────

function WebResults({ results }: { results: WebResultView[] }) {
  const { t } = useTranslation('chat');
  const session = useChatSession();
  if (results.length === 0) return <div className="text-muted-foreground">{t('tool_no_results')}</div>;
  return (
    <CodeSurface>
      <ul className="max-h-80 divide-y divide-border/40 overflow-auto">
        {results.map((result, index) => (
          <li key={`${result.url}:${index}`}>
            <a
              href={result.url}
              title={result.url}
              onClick={(event) => {
                if (routeChatLink(result.url, event, session)) event.preventDefault();
              }}
              className="group/web flex flex-col gap-0.5 px-3 py-1.5 transition-colors hover:bg-hover"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="min-w-0 truncate text-sm text-foreground/90">{result.title}</span>
                <ArrowUpRight aria-hidden className="size-3 shrink-0 text-muted-foreground opacity-0 group-hover/web:opacity-100" />
              </span>
              <span className="truncate text-muted-foreground/70">{urlHost(result.url)}</span>
              {result.snippet && (
                <span className="line-clamp-2 text-muted-foreground">{result.snippet}</span>
              )}
            </a>
          </li>
        ))}
      </ul>
    </CodeSurface>
  );
}

/** First characters of a fetched page shown inline; the model saw all of it. */
const PAGE_PREVIEW_CHARS = 1_600;

function WebPage({ page }: { page: WebPageView }) {
  const { t } = useTranslation('chat');
  const session = useChatSession();
  const preview = page.content.length > PAGE_PREVIEW_CHARS
    ? `${page.content.slice(0, PAGE_PREVIEW_CHARS).trimEnd()}…`
    : page.content;
  return (
    <CodeSurface>
      <a
        href={page.url}
        title={page.url}
        onClick={(event) => {
          if (routeChatLink(page.url, event, session)) event.preventDefault();
        }}
        className="group/web flex min-w-0 items-center gap-1.5 border-b border-border/50 px-3 py-1.5 transition-colors hover:bg-hover"
      >
        <span className="min-w-0 truncate text-sm text-foreground/90">{page.title || t('tool_web_page_untitled')}</span>
        <span className="shrink-0 text-muted-foreground/70">{urlHost(page.url)}</span>
        <ArrowUpRight aria-hidden className="ml-auto size-3 shrink-0 text-muted-foreground opacity-0 group-hover/web:opacity-100" />
      </a>
      <div className="max-h-64 overflow-auto whitespace-pre-wrap wrap-break-word px-3 py-2 leading-relaxed text-muted-foreground">
        {preview || t('tool_output_empty')}
      </div>
    </CodeSurface>
  );
}

// ── Todos ────────────────────────────────────────────────────────────────────

function TodoStatusIcon({ status }: { status: TodoItemView['status'] }) {
  if (status === 'completed') return <CircleCheck aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />;
  if (status === 'in_progress') return <CircleArrowRight aria-hidden className="mt-0.5 size-3.5 shrink-0 text-info" />;
  if (status === 'blocked') return <CircleSlash aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />;
  return <Circle aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/50" />;
}

function TodoChecklist({ items }: { items: TodoItemView[] }) {
  return (
    <ul className="flex flex-col gap-1 py-0.5">
      {items.map((item, index) => (
        <li key={`${index}:${item.content}`} data-todo-status={item.status} className="flex items-start gap-2 text-sm">
          <TodoStatusIcon status={item.status} />
          <span
            className={cn(
              'leading-snug',
              item.status === 'completed' && 'text-muted-foreground/70 line-through decoration-muted-foreground/40',
              item.status === 'in_progress' && 'text-foreground/90',
              item.status !== 'completed' && item.status !== 'in_progress' && 'text-muted-foreground',
            )}
          >
            {item.content}
          </span>
        </li>
      ))}
    </ul>
  );
}

// ── Everything else ──────────────────────────────────────────────────────────

/** Longest argument value shown inline; the full value is in the raw JSON. */
const ARG_VALUE_CHARS = 600;

function ArgsGrid({ args, fallback }: { args: string; fallback?: string }) {
  const parsed = useMemo(() => parseArgsObject(args), [args]);
  const entries = parsed ? Object.entries(parsed) : [];
  if (!parsed || entries.length === 0) {
    return fallback ? <pre className={rawBlockClassName}>{fallback}</pre> : null;
  }
  return (
    <CodeSurface>
      <dl className="grid max-h-80 grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-3 gap-y-1 overflow-auto px-3 py-2">
        {entries.map(([key, value]) => {
          const text = argValueText(value);
          const clipped = text.length > ARG_VALUE_CHARS ? `${text.slice(0, ARG_VALUE_CHARS)}…` : text;
          return (
            <div key={key} className="contents">
              <dt className="font-mono text-muted-foreground/70">{key}</dt>
              <dd className="terminal-text min-w-0 whitespace-pre-wrap wrap-break-word font-mono text-foreground/75">
                {clipped}
              </dd>
            </div>
          );
        })}
      </dl>
    </CodeSurface>
  );
}

/** Strings as-is, lists of scalars inline, anything nested as indented JSON. */
function argValueText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((item) => item === null || typeof item !== 'object')) {
    return value.map((item) => String(item)).join(', ');
  }
  return JSON.stringify(value, null, 2) ?? String(value);
}

const rawBlockClassName = 'max-h-96 max-w-full overflow-auto rounded-lg border border-border/60 bg-muted/20 p-2.5 text-xs leading-relaxed text-foreground/70 break-all whitespace-pre-wrap';

function ResultBlock({ output, failed }: { output: string; failed: boolean }) {
  const { t } = useTranslation('chat');
  return (
    <div>
      <SectionLabel tone={failed ? 'destructive' : 'muted'}>
        {failed ? t('error') : t('tool_result_label')}
      </SectionLabel>
      <pre
        className={cn(
          rawBlockClassName,
          failed && 'border-destructive/25 bg-destructive/10 text-destructive',
        )}
      >
        {output || t('tool_output_empty')}
      </pre>
    </div>
  );
}

function GenericDetails({ args, isError, formattedArgs, formattedOutput }: ToolCallDetailsProps) {
  const { t } = useTranslation('chat');
  return (
    <>
      {args && (
        <div>
          <SectionLabel>{t('tool_arguments')}</SectionLabel>
          <ArgsGrid args={args} fallback={formattedArgs ?? args} />
        </div>
      )}
      {formattedOutput !== undefined && <ResultBlock output={formattedOutput} failed={Boolean(isError)} />}
    </>
  );
}
