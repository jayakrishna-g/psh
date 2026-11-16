/**
 * Console and network diagnostics for a browser tab: the bounded buffers they
 * accumulate in, the shaping of raw CDP payloads, and the read-side filtering.
 *
 * Its own module for the same reason as `accessibility-snapshot.ts` — none of
 * this needs Electron, and keeping it out of `BrowserViewManager` is what makes
 * it directly testable. `BrowserViewManager` imports `electron-log/main.js`, so
 * anything living there can only run inside Electron.
 */

import { isRecord } from '../../../shared/object-guards.js';
import type {
  ChatBrowserConsoleEntry,
  ChatBrowserNetworkEntry,
} from '../../../shared/browser-surface-types.js';

/** Entries retained per tab, per stream, before the oldest are dropped. */
export const CONSOLE_BUFFER_LIMIT = 200;
export const NETWORK_BUFFER_LIMIT = 200;

/** Entries returned when a caller does not ask for a specific number. */
export const DEFAULT_DIAGNOSTICS_LIMIT = 50;

/**
 * A bounded FIFO that remembers how much it threw away.
 *
 * The drop count is reported to the agent rather than kept as an internal
 * detail: "200 entries, 1,840 dropped" tells it that it is looking at a tail
 * and should narrow the filter, which a bare truncated list would not.
 */
export class RingBuffer<T> {
  private items: T[] = [];
  private droppedCount = 0;

  constructor(private readonly limit: number) {}

  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.limit) {
      this.items.shift();
      this.droppedCount += 1;
    }
  }

  /** Newest last. `limit` keeps the most recent N, which is what callers want. */
  read(limit?: number): T[] {
    if (typeof limit !== 'number' || limit <= 0 || limit >= this.items.length) {
      return [...this.items];
    }
    return this.items.slice(this.items.length - limit);
  }

  get dropped(): number {
    return this.droppedCount;
  }

  get size(): number {
    return this.items.length;
  }

  clear(): void {
    this.items = [];
    this.droppedCount = 0;
  }
}

/** Cap on console entries or network rows returned in one call. */
export function clampDiagnosticsLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_DIAGNOSTICS_LIMIT;
  return Math.max(1, Math.min(CONSOLE_BUFFER_LIMIT, Math.floor(limit)));
}

/** CDP console types mapped onto the levels a caller would filter by. */
export function consoleLevel(type: unknown): string {
  if (typeof type !== 'string') return 'log';
  // CDP says "warning"; every developer, and every log filter, says "warn".
  if (type === 'warning') return 'warn';
  // An assertion failure is an error, and nobody filters on `level: "assert"`.
  if (type === 'assert') return 'error';
  return type;
}

/**
 * Render console arguments to a single line.
 *
 * Console args arrive as CDP RemoteObjects: primitives carry `value`, everything
 * else only a `description` — and a plain object carries neither, hence the type
 * fallback. Objects are deliberately not fetched by handle; a log line is not
 * worth a protocol round trip per argument.
 */
export function renderConsoleArgs(args: unknown): string {
  if (!Array.isArray(args)) return '';
  const parts: string[] = [];
  for (const arg of args) {
    if (!isRecord(arg)) continue;
    if ('value' in arg) {
      const value = arg.value;
      parts.push(typeof value === 'string' ? value : JSON.stringify(value) ?? String(value));
      continue;
    }
    if (typeof arg.description === 'string') {
      parts.push(arg.description);
      continue;
    }
    parts.push(typeof arg.type === 'string' ? `[${arg.type}]` : '[object]');
  }
  // One runaway log line must not consume the whole tool result.
  return parts.join(' ').slice(0, 2000);
}

/** Source location of the top call frame, when the page reported a stack. */
export function callFrameLocation(stackTrace: unknown): { url?: string; lineNumber?: number } {
  if (!isRecord(stackTrace) || !Array.isArray(stackTrace.callFrames)) return {};
  const top = stackTrace.callFrames[0];
  if (!isRecord(top)) return {};
  return {
    ...(typeof top.url === 'string' && top.url ? { url: top.url } : {}),
    // CDP line numbers are zero-based; editors and stack traces are not.
    ...(typeof top.lineNumber === 'number' ? { lineNumber: top.lineNumber + 1 } : {}),
  };
}

/** A CDP `Runtime.consoleAPICalled` payload as a console entry. */
export function consoleEntryFromApiCall(
  params: unknown,
  at: number,
): ChatBrowserConsoleEntry | null {
  if (!isRecord(params)) return null;
  return {
    level: consoleLevel(params.type),
    text: renderConsoleArgs(params.args),
    ...callFrameLocation(params.stackTrace),
    at,
  };
}

/** A CDP `Runtime.exceptionThrown` payload as a console entry. */
export function consoleEntryFromException(
  params: unknown,
  at: number,
): ChatBrowserConsoleEntry | null {
  if (!isRecord(params)) return null;
  const details = isRecord(params.exceptionDetails) ? params.exceptionDetails : {};
  const thrown = isRecord(details.exception) ? details.exception : {};
  const text = typeof thrown.description === 'string'
    ? thrown.description
    : typeof details.text === 'string'
      ? details.text
      : 'Uncaught exception';
  return {
    // Its own level, not `error`, so a caller can tell a logged error from a
    // throw that actually broke execution.
    level: 'exception',
    // A description is already a full stack; take its first line as the text so
    // the summary stays readable and keep the whole thing as the stack.
    text: text.split('\n', 1)[0] ?? text,
    ...(typeof details.url === 'string' && details.url ? { url: details.url } : {}),
    ...(typeof details.lineNumber === 'number' ? { lineNumber: details.lineNumber + 1 } : {}),
    ...(text.includes('\n') ? { stack: text } : {}),
    at,
  };
}

/** Filter by level, then keep the most recent `limit`. */
export function selectConsoleEntries(
  entries: readonly ChatBrowserConsoleEntry[],
  level: string | undefined,
  limit: number | undefined,
): ChatBrowserConsoleEntry[] {
  const wanted = level?.trim().toLowerCase() || null;
  const filtered = wanted ? entries.filter((entry) => entry.level === wanted) : entries;
  const count = clampDiagnosticsLimit(limit);
  // Filter before the cap: the errors worth seeing are usually outnumbered by
  // routine logs, so capping first would spend the budget before reaching them.
  return filtered.slice(Math.max(0, filtered.length - count));
}

/** A request that failed outright, or came back 4xx/5xx. */
export function isNetworkProblem(entry: ChatBrowserNetworkEntry): boolean {
  return entry.failed === true || (entry.status ?? 0) >= 400;
}

/** Optionally narrow to problems, then keep the most recent `limit`. */
export function selectNetworkEntries(
  entries: readonly ChatBrowserNetworkEntry[],
  problemsOnly: boolean | undefined,
  limit: number | undefined,
): ChatBrowserNetworkEntry[] {
  const filtered = problemsOnly === true ? entries.filter(isNetworkProblem) : entries;
  const count = clampDiagnosticsLimit(limit);
  return filtered.slice(Math.max(0, filtered.length - count));
}
