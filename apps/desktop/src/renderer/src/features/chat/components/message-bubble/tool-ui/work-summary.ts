/**
 * Counts for the completed-work disclosure ("Worked for 1m 3s · 3 edits ·
 * 2 commands"), so a folded turn still says what it did. Bookkeeping calls
 * (todos, plans, the clock, questions to the user) are left out: they are not
 * work the reader would look for.
 */

import type { TimelineItem } from 'cairnly-runtime-bindings/timeline';
import { toolKindOf, type ToolKind } from './tool-kind';

export const WORK_CATEGORIES = [
  'edits',
  'commands',
  'reads',
  'searches',
  'web',
  'subagents',
  'other',
] as const;

export type WorkCategory = (typeof WORK_CATEGORIES)[number];

export type WorkSummary = {
  counts: Record<WorkCategory, number>;
  failed: number;
};

const CATEGORY_BY_KIND: Partial<Record<ToolKind, WorkCategory>> = {
  edit: 'edits',
  write: 'edits',
  command: 'commands',
  shell: 'commands',
  read: 'reads',
  list: 'reads',
  grep: 'searches',
  glob: 'searches',
  'web-search': 'web',
  'web-fetch': 'web',
  browser: 'web',
  task: 'subagents',
  memory: 'other',
  skill: 'other',
  mcp: 'other',
  generic: 'other',
};

export type WorkToolCall = {
  name: string;
  state: string;
  isError?: boolean;
};

export function workCategoryOf(name: string): WorkCategory | null {
  return CATEGORY_BY_KIND[toolKindOf(name)] ?? null;
}

export function summarizeWork(calls: Iterable<WorkToolCall>): WorkSummary {
  const counts = Object.fromEntries(WORK_CATEGORIES.map((category) => [category, 0])) as Record<WorkCategory, number>;
  let failed = 0;
  for (const call of calls) {
    const category = workCategoryOf(call.name);
    if (category) counts[category] += 1;
    if (call.state === 'error' || call.isError) failed += 1;
  }
  return { counts, failed };
}

/** Every tool call in the given timeline items, in order. */
export function* timelineToolCalls(items: Iterable<TimelineItem>): Generator<WorkToolCall> {
  for (const item of items) {
    if (item.kind === 'tool-result-orphan') {
      yield { name: item.part.name, state: 'completed', isError: item.part.isError };
      continue;
    }
    if (item.kind !== 'activity-group') continue;
    for (const step of item.steps) {
      if (step.kind === 'tool-call') yield step.item;
    }
  }
}
