/**
 * Tool-call classification and result parsing for the transcript's tool rows.
 *
 * The row label itself (tense-aware verb + argument) comes from the shared
 * `formatToolLabel` in runtime-bindings; this module adds what only the
 * desktop renders: which icon and detail view a call gets, the MCP server a
 * call belongs to, and compact summaries parsed out of tool results ("12
 * files", "exit 2"). Everything here is pure so it can be unit-tested, and
 * every parser returns `null` on a shape it does not recognise so the view
 * falls back to the raw output instead of guessing.
 */

export type ToolKind =
  | 'read'
  | 'write'
  | 'edit'
  | 'list'
  | 'glob'
  | 'grep'
  | 'command'
  | 'shell'
  | 'web-search'
  | 'web-fetch'
  | 'todo'
  | 'memory'
  | 'plan'
  | 'skill'
  | 'task'
  | 'question'
  | 'browser'
  | 'time'
  | 'mcp'
  | 'generic';

/** Tool-name → kind for the built-in harness tools (server prefix stripped). */
const KIND_BY_NAME: Record<string, ToolKind> = {
  read: 'read',
  write: 'write',
  edit: 'edit',
  read_file: 'read',
  write_file: 'write',
  edit_file: 'edit',
  hashline_edit: 'edit',
  ls: 'list',
  glob: 'glob',
  grep: 'grep',
  execute: 'command',
  run_in_background: 'command',
  read_output: 'shell',
  kill_shell: 'shell',
  list_shells: 'shell',
  web_search: 'web-search',
  duckduckgo_search: 'web-search',
  web_fetch: 'web-fetch',
  read_todos: 'todo',
  write_todos: 'todo',
  add_todo: 'todo',
  update_todo_status: 'todo',
  remove_todo: 'todo',
  read_memory: 'memory',
  list_memory: 'memory',
  read_memory_entry: 'memory',
  write_memory_entry: 'memory',
  append_memory: 'memory',
  forget_memory_entry: 'memory',
  search_memory: 'memory',
  search_transcript: 'grep',
  read_transcript: 'read',
  read_active_plan: 'plan',
  list_plans: 'plan',
  write_plan: 'plan',
  edit_plan: 'plan',
  list_skills: 'skill',
  load_skill: 'skill',
  read_skill_resource: 'skill',
  run_skill_script: 'skill',
  subagent: 'task',
  check_subagent: 'task',
  stop_subagent: 'task',
  task: 'task',
  check_task: 'task',
  answer_subagent: 'task',
  list_active_tasks: 'task',
  wait_tasks: 'task',
  soft_cancel_task: 'task',
  hard_cancel_task: 'task',
  ask_user_question: 'question',
  current_time: 'time',
};

function own<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

export type ParsedToolName = {
  /** MCP server alias the tool is namespaced under, when the name carries one. */
  server: string | null;
  /** The tool's own name, without the server namespace. */
  action: string;
};

/**
 * Splits `server:tool`, `server__tool` (MR Hub's `mr_hub__list`; chats from
 * before it was renamed hold `mr_hub___list`, so any run of two or more `_`
 * splits) and the `mcp__server__tool` spelling of `mcp.json` servers into
 * server and action.
 */
export function parseToolName(name: string): ParsedToolName {
  const colon = name.lastIndexOf(':');
  if (colon > 0 && colon < name.length - 1) {
    return { server: name.slice(0, colon), action: name.slice(colon + 1) };
  }
  const unprefixed = name.replace(/^mcp_{2,}/i, '');
  const match = /^(.+?)_{2,}(.+)$/.exec(unprefixed);
  if (match) return { server: match[1]!, action: match[2]! };
  return { server: null, action: name };
}

export function toolKindOf(name: string): ToolKind {
  const { server, action } = parseToolName(name);
  const key = action.toLowerCase();
  if (/^browser_/.test(key) || /^browser$/i.test(server ?? '')) return 'browser';
  const builtin = own(KIND_BY_NAME, key);
  if (builtin) return builtin;
  return server ? 'mcp' : 'generic';
}

/** `list_open-issues` / `listOpenIssues` → "List open issues". */
export function humanizeToolAction(action: string): string {
  const words = action
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_\-.]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  if (words.length === 0) return action;
  const sentence = words.join(' ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

export function parseArgsObject(args: string | undefined): Record<string, unknown> | null {
  if (!args) return null;
  try {
    const parsed: unknown = JSON.parse(args);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const SUMMARY_KEY_PRIORITY = [
  'query', 'q', 'question', 'name', 'title', 'path', 'file', 'url', 'repo',
  'project', 'id', 'key', 'email', 'channel', 'branch', 'state', 'status',
];

function clip(value: string, max: number): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function scalarText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() ? value : null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')) {
    return value.join(', ');
  }
  return null;
}

/**
 * The two most telling scalar arguments of an unrecognised (usually MCP)
 * call, as `key: value · key: value`, so its row says what it acted on.
 */
export function summarizeToolArgs(args: string | undefined, maxPairs = 2): string | null {
  const parsed = parseArgsObject(args);
  if (!parsed) return null;
  const keys = Object.keys(parsed);
  const ordered = [
    ...SUMMARY_KEY_PRIORITY.filter((key) => keys.includes(key)),
    ...keys.filter((key) => !SUMMARY_KEY_PRIORITY.includes(key)),
  ];
  const pairs: string[] = [];
  for (const key of ordered) {
    const text = scalarText(parsed[key]);
    if (text === null) continue;
    pairs.push(`${key}: ${clip(text, 40)}`);
    if (pairs.length >= maxPairs) break;
  }
  return pairs.length > 0 ? pairs.join(' · ') : null;
}

/** Splits a path into its directory and file name for two-tone display. */
export function splitPath(path: string): { dir: string; base: string } {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const index = normalized.lastIndexOf('/');
  if (index === -1) return { dir: '', base: normalized };
  return { dir: normalized.slice(0, index), base: normalized.slice(index + 1) };
}

/** The path argument of file tools, read from complete or streaming args. */
export function toolPathArg(args: string | undefined): string | null {
  const parsed = parseArgsObject(args);
  const value = parsed?.path ?? parsed?.file_path ?? parsed?.file ?? parsed?.filename;
  return typeof value === 'string' && value.trim() ? value : null;
}

// The execute tool's status line: "Command succeeded (exit code 0, 2.3s):",
// "Command failed (exit code 1, 41s):" or "Command finished (2.3s):". Results
// from older runtimes carry it only on failure, as "Command failed (exit code 1):".
const COMMAND_RESULT_RE = /^Command (failed|succeeded|finished) \((?:exit code (-?\d+))?(?:, )?[^)]*\):/;

/** Exit code of a failed foreground command, from the execute tool's status line. */
export function commandExitCode(output: string | undefined): number | null {
  if (!output) return null;
  const match = COMMAND_RESULT_RE.exec(output);
  return match?.[1] === 'failed' && match[2] !== undefined ? Number(match[2]) : null;
}

/** Drops the execute tool's status line, which the row already shows, from the output. */
export function stripCommandResultHeader(output: string): string {
  return COMMAND_RESULT_RE.test(output) ? output.replace(/^[^\n]*\n?/, '') : output;
}

// CSI / OSC escape sequences, so a live tail shows text rather than codes.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;

/** A line as a terminal would end up showing it: ANSI stripped, only the final redraw of a `\r` progress line. */
function visibleLine(raw: string): string {
  const redraws = raw.split('\r');
  return redraws[redraws.length - 1]!.replace(ANSI_RE, '').trim()
    || redraws.map((part) => part.replace(ANSI_RE, '').trim()).filter(Boolean).pop()
    || '';
}

/** The last `count` visible lines of a command's output, oldest first. */
export function lastOutputLines(output: string | undefined, count: number, maxScan = 4_096): string[] {
  if (!output || count < 1) return [];
  const tail = output.length > maxScan ? output.slice(-maxScan) : output;
  const lines = tail.split('\n');
  const out: string[] = [];
  for (let index = lines.length - 1; index >= 0 && out.length < count; index -= 1) {
    const visible = visibleLine(lines[index]!);
    if (visible) out.unshift(visible);
  }
  return out;
}

/** The last visible line of a running command's output. */
export function lastOutputLine(output: string | undefined, maxScan = 4_096): string | null {
  return lastOutputLines(output, 1, maxScan)[0] ?? null;
}

type ImageSummary = { type: 'binary_content'; media_type: string; size_bytes?: number };

function isImageSummary(value: unknown): value is ImageSummary {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.type === 'binary_content' && typeof record.media_type === 'string' && record.media_type.startsWith('image/');
}

/**
 * A result that carries an image (a screenshot, an image file) arrives as a
 * list of text and image summaries, the image's bytes having gone to the
 * model only. Its text, with a placeholder per image, instead of escaped
 * JSON; null for any other output.
 */
export function textWithImages(output: string | undefined): string | null {
  if (!output?.startsWith('[')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || !parsed.some(isImageSummary)) return null;
  if (!parsed.every((part) => typeof part === 'string' || isImageSummary(part))) return null;
  return parsed
    .map((part: string | ImageSummary) => {
      if (typeof part === 'string') return part;
      const size = typeof part.size_bytes === 'number' ? `, ${Math.max(1, Math.round(part.size_bytes / 1024))} KB` : '';
      return `[${part.media_type}${size}]`;
    })
    .join('\n\n');
}

/**
 * File and search tools report failures as an `Error: …` result rather than
 * raising, so the call itself "completes". Commands are excluded: their
 * output is the program's, and the exit code is the failure signal.
 */
export function toolOutputLooksFailed(kind: ToolKind, output: string | undefined): boolean {
  if (!output || kind === 'command' || kind === 'shell') return false;
  return /^Error\b/.test(output.trimStart());
}

export type ToolResultEntry = {
  path: string;
  line?: number;
  text?: string;
  isDirectory?: boolean;
};

export type ToolResultSummary = {
  unit: 'files' | 'matches' | 'entries';
  /** Everything the tool found, including entries it elided from the output. */
  total: number;
  entries: ToolResultEntry[];
};

const MORE_RE = /^\.\.\. and (\d+) more/;

function listedLines(lines: string[]): { entries: string[]; more: number } {
  const entries: string[] = [];
  let more = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const moreMatch = MORE_RE.exec(line);
    if (moreMatch) {
      more += Number(moreMatch[1]);
      continue;
    }
    entries.push(line);
  }
  return { entries, more };
}

/**
 * Parses the console toolset's grep / glob / ls results. Returns null for
 * anything else (errors, a changed format) so the caller shows raw output.
 */
export function parseSearchResult(kind: ToolKind, output: string | undefined): ToolResultSummary | null {
  if (!output) return null;
  const [header = '', ...rest] = output.replace(/\r\n/g, '\n').split('\n');

  if (kind === 'glob') {
    if (/^No files matching /.test(header)) return { unit: 'files', total: 0, entries: [] };
    const found = /^Found (\d+) file\(s\) matching /.exec(header);
    if (!found) return null;
    const { entries } = listedLines(rest);
    return { unit: 'files', total: Number(found[1]), entries: entries.map((path) => ({ path })) };
  }

  if (kind === 'grep') {
    if (/^No matches for /.test(header)) return { unit: 'matches', total: 0, entries: [] };
    const count = /^Found (\d+) match\(es\) for /.exec(header);
    if (count) return { unit: 'matches', total: Number(count[1]), entries: [] };
    if (/^Files containing /.test(header)) {
      const { entries, more } = listedLines(rest);
      return { unit: 'files', total: entries.length + more, entries: entries.map((path) => ({ path })) };
    }
    if (/^Matches for /.test(header)) {
      const { entries, more } = listedLines(rest);
      const parsed = entries.map((line): ToolResultEntry => {
        const match = /^(.+?):(\d+): ?(.*)$/.exec(line);
        return match
          ? { path: match[1]!, line: Number(match[2]), text: match[3] }
          : { path: line };
      });
      return { unit: 'matches', total: parsed.length + more, entries: parsed };
    }
    return null;
  }

  if (kind === 'list') {
    if (/^Directory '.*' is empty or does not exist$/.test(header)) {
      return { unit: 'entries', total: 0, entries: [] };
    }
    if (!/^Contents of .*:$/.test(header)) return null;
    const { entries } = listedLines(rest);
    return {
      unit: 'entries',
      total: entries.length,
      entries: entries.map((line) => {
        if (line.endsWith('/')) return { path: line.slice(0, -1), isDirectory: true };
        return { path: line.replace(/ \(\d+ bytes\)$/, '') };
      }),
    };
  }

  return null;
}

export type ReadOutputLine = { number: number | null; text: string };

const NUMBERED_LINE_RE = /^\s*(\d+)\t(.*)$/;
const HASHLINE_RE = /^(\d+):[0-9a-zA-Z]{2}\|(.*)$/;

/**
 * Splits read_file output (`cat -n` style, or hashline `12:ab|text`) into a
 * line-number gutter and text. Lines without a number keep a blank gutter.
 */
export function parseReadOutput(output: string): ReadOutputLine[] {
  return output.replace(/\r\n/g, '\n').split('\n').map((line) => {
    const numbered = NUMBERED_LINE_RE.exec(line) ?? HASHLINE_RE.exec(line);
    return numbered
      ? { number: Number(numbered[1]), text: numbered[2]! }
      : { number: null, text: line };
  });
}

export type TodoItemView = {
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'blocked';
};

const TODO_STATUSES = new Set(['pending', 'in_progress', 'completed', 'blocked']);

/** The list a write_todos call set, or null for any other todo call. */
export function parseTodosArg(args: string | undefined): TodoItemView[] | null {
  const todos = parseArgsObject(args)?.todos;
  if (!Array.isArray(todos)) return null;
  const items: TodoItemView[] = [];
  for (const todo of todos) {
    if (!todo || typeof todo !== 'object') continue;
    const record = todo as Record<string, unknown>;
    const content = typeof record.content === 'string' ? record.content : null;
    const status = typeof record.status === 'string' && TODO_STATUSES.has(record.status)
      ? (record.status as TodoItemView['status'])
      : 'pending';
    if (content) items.push({ content, status });
  }
  return items.length > 0 ? items : null;
}

export type WebResultView = { title: string; url: string; snippet?: string };

const PROBE_WARNING_KEYS = ['_cairnly_untrusted_content_warning', '_cairnly_content_scan_warning'];

/**
 * A tool's own value when the Runtime's injection probe has wrapped it as
 * `{ result, <warning key>: banner }` to carry a warning beside it.
 */
export function unwrapProbedResult(parsed: unknown): unknown {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed;
  const keys = Object.keys(parsed);
  const wrapped = keys.includes('result')
    && keys.some((key) => PROBE_WARNING_KEYS.includes(key))
    && keys.every((key) => key === 'result' || PROBE_WARNING_KEYS.includes(key));
  return wrapped ? (parsed as { result: unknown }).result : parsed;
}

/**
 * Web search results from a JSON array (DuckDuckGo-style `title`/`href`/`body`
 * or `title`/`url`/`snippet`), or a `{ results: [...] }` wrapper.
 */
export function parseWebSearchResults(output: string | undefined): WebResultView[] | null {
  if (!output) return null;
  let parsed: unknown;
  try {
    parsed = unwrapProbedResult(JSON.parse(output));
  } catch {
    return null;
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { results?: unknown }).results)
      ? (parsed as { results: unknown[] }).results
      : null;
  if (!list) return null;
  const results: WebResultView[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const url = [record.href, record.url, record.link].find((value) => typeof value === 'string') as string | undefined;
    if (!url) continue;
    const title = typeof record.title === 'string' && record.title.trim() ? record.title : url;
    const snippetValue = [record.body, record.snippet, record.description, record.content]
      .find((value) => typeof value === 'string') as string | undefined;
    results.push({ title, url, ...(snippetValue ? { snippet: snippetValue } : {}) });
  }
  return results;
}

export type WebPageView = { url: string; title: string; content: string };

/** The `{ url, title, content }` record web_fetch returns for text pages. */
export function parseWebFetchResult(output: string | undefined): WebPageView | null {
  const parsed = parseArgsObject(output);
  if (!parsed || typeof parsed.url !== 'string' || typeof parsed.content !== 'string') return null;
  return {
    url: parsed.url,
    title: typeof parsed.title === 'string' ? parsed.title : '',
    content: parsed.content,
  };
}

/** Host of a URL for compact display, or the input when it is not a URL. */
export function urlHost(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
}
