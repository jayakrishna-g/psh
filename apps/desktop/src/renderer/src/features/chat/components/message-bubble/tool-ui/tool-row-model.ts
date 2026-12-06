/**
 * What a tool row says, derived once per call from its name, args, state and
 * result: kind (which detail view), verb, the target it acted on, and the
 * trailing facts (diffstat, result count, exit code, failure). Pure — the
 * localized verb comes in through `label` from `formatToolLabel`.
 */

import type { FormattedToolLabel, ToolDiffStat } from 'cairnly-runtime-bindings/tool-labels';
import { toolCallDiff } from './line-diff';
import {
  commandExitCode,
  humanizeToolAction,
  parseSearchResult,
  parseTodosArg,
  parseToolName,
  parseWebSearchResults,
  summarizeToolArgs,
  toolKindOf,
  toolOutputLooksFailed,
  toolPathArg,
  type ToolKind,
} from './tool-kind';

export type ToolRowTarget =
  /** A file or directory: file name first, its folder quieter after it. */
  | { kind: 'path'; value: string }
  /** A command, pattern or other literal: monospace, no ligatures. */
  | { kind: 'code'; value: string }
  | { kind: 'text'; value: string };

export type ToolCallState = 'started' | 'running' | 'completed' | 'error' | 'aborted';

export type ToolResultCount = {
  unit: 'files' | 'matches' | 'entries' | 'results';
  count: number;
};

export type ToolRowModel = {
  kind: ToolKind;
  verb: string;
  target: ToolRowTarget | null;
  /** A described command's own text, shown quieter after its description. */
  command: string | null;
  server: string | null;
  stopped?: string;
  diff: ToolDiffStat | null;
  exitCode: number | null;
  failed: boolean;
  resultCount: ToolResultCount | null;
  todoProgress: { done: number; total: number } | null;
};

const PATH_KINDS = new Set<ToolKind>(['read', 'write', 'edit', 'list']);
const CODE_KINDS = new Set<ToolKind>(['command', 'shell', 'grep', 'glob']);

/**
 * How a row shows the thing a call acted on, by the kind of tool. A path
 * comes from the args once they are complete: the label clips long
 * arguments at the end, which would cut off the file name.
 */
export function toolRowTarget(kind: ToolKind, value: string, args?: string): ToolRowTarget {
  if (PATH_KINDS.has(kind)) return { kind: 'path', value: toolPathArg(args) ?? value };
  if (CODE_KINDS.has(kind)) return { kind: 'code', value };
  // A fetched page reads as where it is; the scheme is noise in a row.
  if (kind === 'web-fetch') return { kind: 'text', value: value.replace(/^https?:\/\//, '').replace(/\/$/, '') };
  return { kind: 'text', value };
}

function resultCountFor(kind: ToolKind, output: string | undefined): ToolResultCount | null {
  if (kind === 'grep' || kind === 'glob' || kind === 'list') {
    const summary = parseSearchResult(kind, output);
    return summary ? { unit: summary.unit, count: summary.total } : null;
  }
  if (kind === 'web-search') {
    const results = parseWebSearchResults(output);
    return results ? { unit: 'results', count: results.length } : null;
  }
  return null;
}

/** The description an agent gave a command and the command, once the args are readable. */
function describedCommand(args: string): { description: string; command: string | null } | null {
  try {
    const parsed = JSON.parse(args) as { description?: unknown; command?: unknown };
    if (typeof parsed?.description !== 'string' || !parsed.description.trim()) return null;
    const command = typeof parsed.command === 'string' ? parsed.command.trim().split('\n')[0] : '';
    return { description: parsed.description, command: command || null };
  } catch {
    return null;
  }
}

export function buildToolRowModel({
  name,
  args,
  state,
  output,
  isError,
  label,
  streamingDiff,
}: {
  name: string;
  args: string;
  state: ToolCallState;
  output?: string;
  isError?: boolean;
  label: FormattedToolLabel;
  /** Live line counts while an edit's args stream in (`formatToolDiffStat`). */
  streamingDiff: ToolDiffStat | null;
}): ToolRowModel {
  const kind = toolKindOf(name);
  const parsedName = parseToolName(name);
  const settled = state !== 'started' && state !== 'running';

  let target: ToolRowTarget | null = null;
  let command: string | null = null;
  if (label.matched && label.arg) {
    target = toolRowTarget(kind, label.arg, args);
    // A command's own description reads as a sentence, not as code, and the
    // command follows it, so a row says both what runs and what it is for.
    const described = kind === 'command' ? describedCommand(args) : null;
    if (described) {
      target = { kind: 'text', value: label.arg };
      command = described.command;
    }
  }
  else if (!label.matched) {
    const summary = summarizeToolArgs(args);
    if (summary) target = { kind: 'text', value: summary };
  }

  // Streaming counts total the old/new bodies; once the args are complete,
  // the real line diff says what actually changed.
  let diff = streamingDiff;
  if (settled && (kind === 'edit' || kind === 'write')) {
    const exact = toolCallDiff(name, args);
    if (exact) diff = exact.added > 0 || exact.removed > 0 ? { added: exact.added, removed: exact.removed } : null;
  }

  const exitCode = kind === 'command' ? commandExitCode(output) : null;
  const failed = state === 'error'
    || Boolean(isError)
    || exitCode !== null
    || toolOutputLooksFailed(kind, output);

  const todos = kind === 'todo' ? parseTodosArg(args) : null;

  // A command row says what the command is for, or the command itself: its
  // verb ("Ran command") repeated on every row and added nothing. Anything
  // that cannot say that keeps its verb.
  const verbless = kind === 'command' && target !== null;

  return {
    kind,
    verb: verbless ? '' : label.matched ? label.verb : humanizeToolAction(parsedName.action),
    target,
    command,
    server: kind === 'mcp' ? parsedName.server : null,
    ...(label.stopped ? { stopped: label.stopped } : {}),
    diff,
    exitCode,
    failed,
    resultCount: failed ? null : resultCountFor(kind, output),
    todoProgress: todos
      ? { done: todos.filter((todo) => todo.status === 'completed').length, total: todos.length }
      : null,
  };
}
