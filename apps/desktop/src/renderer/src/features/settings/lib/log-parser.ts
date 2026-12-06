/**
 * Turns the tail of a log file into entries a viewer can filter. One parser
 * reads every log Cairnly writes on this computer:
 *
 * - desktop `main.log` (electron-log): `[2026-10-10 02:38:06.270] [info]  [main] text`
 * - Runtime `runtime.log` (structlog): `2026-10-10 02:39:36 [debug    ] text key=value`
 * - Runtime `server.log` / `access.log` (uvicorn): `2026-10-10T02:39:03-0700 INFO [uvicorn.error] text`
 * - `setup.ndjson` / `lazy-install.ndjson`: one JSON object per line
 * - Python warnings the runtime prints to stderr: `/path/x.py:12: UserWarning: text`
 *
 * A line that starts none of these continues the entry above it (stack frames,
 * pretty-printed objects), so a multi-line entry filters as one.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogEntry = {
  /** Position in the parsed text; stable while the same text is shown. */
  index: number;
  /** As written in the file, without normalising time zones. */
  timestamp: string | null;
  level: LogLevel | null;
  /** The leading `[tag]` of the message, e.g. `chat-browser` or `uvicorn.access`. */
  scope: string | null;
  message: string;
  /** Lines that belong to this entry: stack frames, wrapped objects. */
  continuation: string[];
};

export type LogLevelCounts = Record<LogLevel, number>;

const ELECTRON_LINE = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)\] \[([a-z]+)\]\s?(.*)$/;
const STRUCTLOG_LINE = /^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?) \[([a-zA-Z]+)\s*\]\s?(.*)$/;
const UVICORN_LINE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?) ([A-Z]+) (.*)$/;
const LEADING_SCOPE = /^\[([^\]\s]{1,64})\]\s*(.*)$/s;
/** Python's `warnings` output on stderr: `/path/module.py:132: UserWarning: text`. */
const PYTHON_WARNING = /^(?:[A-Za-z]:)?[^:\s][^:]*\.py:\d+: ([A-Za-z]*Warning): (.*)$/;

export function normalizeLogLevel(value: unknown): LogLevel | null {
  if (typeof value !== 'string') return null;
  switch (value.trim().toLowerCase()) {
    case 'silly':
    case 'verbose':
    case 'trace':
    case 'debug':
      return 'debug';
    case 'info':
    case 'notice':
    case 'log':
      return 'info';
    case 'warn':
    case 'warning':
      return 'warn';
    case 'error':
    case 'err':
    case 'critical':
    case 'fatal':
    case 'exception':
      return 'error';
    default:
      return null;
  }
}

export function parseLogText(text: string): LogEntry[] {
  const entries: LogEntry[] = [];
  const lines = text.split(/\r?\n/);
  // A file ends with a newline; the empty string after it is not a line.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  for (const line of lines) {
    const header = parseHeader(line);
    if (header) {
      entries.push({ index: entries.length, ...header, continuation: [] });
      continue;
    }
    const previous = entries[entries.length - 1];
    if (previous) {
      previous.continuation.push(line);
    } else if (line.trim()) {
      entries.push({ index: 0, timestamp: null, level: null, scope: null, message: line, continuation: [] });
    }
  }
  return entries;
}

function parseHeader(line: string): Omit<LogEntry, 'index' | 'continuation'> | null {
  const electron = ELECTRON_LINE.exec(line);
  if (electron) return withScope(electron[1], normalizeLogLevel(electron[2]), electron[3]);

  const structlog = STRUCTLOG_LINE.exec(line);
  if (structlog) return withScope(structlog[1], normalizeLogLevel(structlog[2]), structlog[3]);

  const uvicorn = UVICORN_LINE.exec(line);
  if (uvicorn) {
    const level = normalizeLogLevel(uvicorn[2]);
    if (level) return withScope(uvicorn[1], level, uvicorn[3]);
  }

  if (line.startsWith('{')) return parseJsonLine(line);

  const warning = PYTHON_WARNING.exec(line);
  if (warning) return { timestamp: null, level: 'warn', scope: warning[1], message: warning[2] };
  return null;
}

function withScope(
  timestamp: string,
  level: LogLevel | null,
  rest: string,
): Omit<LogEntry, 'index' | 'continuation'> {
  const scoped = LEADING_SCOPE.exec(rest.trimStart());
  if (scoped) return { timestamp, level, scope: scoped[1], message: scoped[2] };
  return { timestamp, level, scope: null, message: rest.trimStart() };
}

function parseJsonLine(line: string): Omit<LogEntry, 'index' | 'continuation'> | null {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const fields = record as Record<string, unknown>;
  const detail = isRecord(fields.detail) ? fields.detail : null;
  const error = stringField(fields.error) ?? stringField(fields.lastError) ?? stringField(detail?.error);
  const level = normalizeLogLevel(fields.level)
    ?? (error || fields.phase === 'failed' || detail?.phase === 'failed' ? 'error' : 'info');
  const scope = stringField(fields.group) ?? stringField(detail?.stage) ?? stringField(fields.event);
  const summary = [
    stringField(detail?.message) ?? stringField(fields.message),
    stringField(detail?.tool),
    stringField(detail?.phase) ?? stringField(fields.phase),
    error,
  ].filter((part, index, parts): part is string => Boolean(part) && parts.indexOf(part) === index);
  return {
    timestamp: stringField(fields.ts) ?? stringField(fields.timestamp) ?? stringField(fields.time),
    level,
    scope,
    message: summary.length > 0 ? summary.join(' · ') : line,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringField(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

export function countLogLevels(entries: readonly LogEntry[]): LogLevelCounts {
  const counts: LogLevelCounts = { debug: 0, info: 0, warn: 0, error: 0 };
  for (const entry of entries) {
    if (entry.level) counts[entry.level] += 1;
  }
  return counts;
}

export type LogLevelFilter = 'all' | 'warn' | 'error';

/** Entries at the `level` floor or worse whose text contains `query` (case-insensitive). */
export function filterLogEntries(
  entries: readonly LogEntry[],
  { level, query }: { level: LogLevelFilter; query: string },
): LogEntry[] {
  const needle = query.trim().toLowerCase();
  return entries.filter((entry) => {
    if (level === 'error' && entry.level !== 'error') return false;
    if (level === 'warn' && entry.level !== 'warn' && entry.level !== 'error') return false;
    if (!needle) return true;
    return entryText(entry).toLowerCase().includes(needle);
  });
}

/** The entry as plain text, the way it reads in the file. */
export function entryText(entry: LogEntry): string {
  const head = [
    entry.timestamp,
    entry.level?.toUpperCase(),
    entry.scope ? `[${entry.scope}]` : null,
    entry.message,
  ].filter(Boolean).join(' ');
  return entry.continuation.length > 0 ? `${head}\n${entry.continuation.join('\n')}` : head;
}

/**
 * Date and time of a timestamp as the viewer shows them. A timestamp with a
 * zone (`…Z`, `…-0700`) is shown in local time like the others, which are
 * already local.
 */
export function logTimestampParts(timestamp: string | null): { date: string; time: string } | null {
  if (!timestamp) return null;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(timestamp)) {
    const date = new Date(timestamp.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    if (!Number.isNaN(date.getTime())) {
      const pad = (value: number) => String(value).padStart(2, '0');
      return {
        date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
        time: `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
      };
    }
  }
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(timestamp);
  return match ? { date: match[1], time: match[2] } : null;
}
