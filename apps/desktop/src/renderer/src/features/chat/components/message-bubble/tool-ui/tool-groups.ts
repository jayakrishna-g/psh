/**
 * A tool run owns one stable disclosure from its first call.
 *
 * An agent turn is often a burst of reads, searches and commands between two
 * pieces of prose. Its group exists immediately and follows pending work;
 * once it settles, it summarises the run ("Read 3 files ·
 * Ran 2 commands") and opens to the individual rows. Reasoning between the
 * calls stays inside the run. Calls that carry their own surface — a
 * live command output, sub-agent card, an interactive MCP result — stand
 * alone, so their live content stays visible. Calls that spawn subagents,
 * back to back, are one delegation: a collapsible block of their agents.
 */

import type { ActivityStep, ToolCallItem } from 'cairnly-runtime-bindings/timeline';
import { isSpawnCall } from '@/features/chat/lib/subagent-view';
import {
  commandExitCode,
  toolKindOf,
  toolOutputLooksFailed,
  toolPathArg,
  type ToolKind,
} from './tool-kind';

export type IndexedStep = { step: ActivityStep; index: number };

export type ActivityEntry =
  | ({ kind: 'step' } & IndexedStep)
  | {
      kind: 'group';
      /** Stable while the run grows: keyed by its first call. */
      id: string;
      entries: IndexedStep[];
      calls: ToolCallItem[];
    }
  | {
      /** Subagents spawned side by side: one block, keyed by its first spawn. */
      kind: 'delegation';
      id: string;
      entries: IndexedStep[];
      calls: ToolCallItem[];
    };

function isCommand(call: ToolCallItem): boolean {
  const kind = toolKindOf(call.name);
  return kind === 'command' || kind === 'shell';
}

/**
 * Sub-agent cards and interactive MCP results stand alone. A command does not:
 * the run's collapsed header shows the one that is running (with its live tail
 * and Send to background control), and says "Ran 10 commands" once it settles.
 */
function standsAlone(call: ToolCallItem): boolean {
  return toolKindOf(call.name) === 'task' || Boolean(call.mcpApp);
}

export function groupActivitySteps(steps: readonly ActivityStep[]): ActivityEntry[] {
  const out: ActivityEntry[] = [];
  let run: IndexedStep[] = [];
  // Calls that spawn subagents, back to back: the agents of one fan-out.
  let spawns: IndexedStep[] = [];
  const flushSpawns = () => {
    if (spawns.length === 0) return;
    const calls = spawns.flatMap(({ step }) => (step.kind === 'tool-call' ? [step.item] : []));
    out.push({ kind: 'delegation', id: `delegation-${calls[0]!.id}`, entries: spawns, calls });
    spawns = [];
  };
  const flush = () => {
    const calls = run.flatMap(({ step }) => (step.kind === 'tool-call' ? [step.item] : []));
    // A lone settled command is its own row: a group of one would only wrap
    // it in a second disclosure.
    if (calls.length === 1 && isCommand(calls[0]!)) {
      out.push(...run.map((entry): ActivityEntry => ({ kind: 'step', ...entry })));
    } else if (calls.length > 0) {
      out.push({ kind: 'group', id: `group-${calls[0]!.id}`, entries: run, calls });
    } else {
      out.push(...run.map((entry): ActivityEntry => ({ kind: 'step', ...entry })));
    }
    run = [];
  };
  steps.forEach((step, index) => {
    if (step.kind === 'tool-call' && isSpawnCall(step.item)) {
      flush();
      spawns.push({ step, index });
      return;
    }
    flushSpawns();
    // Reasoning painted before the run must not move inside it when a call
    // arrives. Reasoning between calls stays in the already-existing group.
    if (step.kind === 'reasoning' && run.length === 0) {
      out.push({ kind: 'step', step, index });
      return;
    }
    if (step.kind === 'tool-call' && standsAlone(step.item)) {
      flush();
      out.push({ kind: 'step', step, index });
      return;
    }
    run.push({ step, index });
  });
  flush();
  flushSpawns();
  return out;
}

export type GroupPhraseKey =
  | 'read'
  | 'list'
  | 'search'
  | 'edit'
  | 'command'
  | 'web_search'
  | 'web_fetch'
  | 'todo'
  | 'other';

const PHRASE_BY_KIND: Partial<Record<ToolKind, GroupPhraseKey>> = {
  read: 'read',
  list: 'list',
  grep: 'search',
  glob: 'search',
  edit: 'edit',
  write: 'edit',
  command: 'command',
  shell: 'command',
  'web-search': 'web_search',
  'web-fetch': 'web_fetch',
  todo: 'todo',
};

/** Phrases counting files, not calls: reading one file twice is still one file. */
const COUNTS_DISTINCT_PATHS = new Set<GroupPhraseKey>(['read', 'list', 'edit']);

export type GroupPhrase = { key: GroupPhraseKey; count: number };

/** One phrase per kind of work, in the order the run first did it. */
export function groupPhrases(calls: readonly ToolCallItem[]): GroupPhrase[] {
  const order: GroupPhraseKey[] = [];
  const seen = new Map<GroupPhraseKey, Set<string>>();
  for (const call of calls) {
    const key = PHRASE_BY_KIND[toolKindOf(call.name)] ?? 'other';
    if (!seen.has(key)) {
      seen.set(key, new Set());
      order.push(key);
    }
    const identity = COUNTS_DISTINCT_PATHS.has(key) ? toolPathArg(call.args) ?? call.id : call.id;
    seen.get(key)!.add(identity);
  }
  return order.map((key) => ({ key, count: seen.get(key)!.size }));
}

/** The icon a settled group wears: its calls' kind when they agree. */
export function groupKind(calls: readonly ToolCallItem[]): ToolKind | 'group' {
  const kinds = new Set(calls.map((call) => toolKindOf(call.name)));
  return kinds.size === 1 ? [...kinds][0]! : 'group';
}

export function callFailed(call: ToolCallItem): boolean {
  const kind = toolKindOf(call.name);
  return call.state === 'error'
    || Boolean(call.isError)
    || (kind === 'command' && commandExitCode(call.output) !== null)
    || toolOutputLooksFailed(kind, call.output);
}

export function groupFailures(calls: readonly ToolCallItem[]): number {
  return calls.filter(callFailed).length;
}
