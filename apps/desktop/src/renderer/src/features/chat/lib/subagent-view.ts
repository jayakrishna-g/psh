import type { ToolCallItem } from 'cairnly-runtime-bindings/timeline';
import type { SubAgentTask } from 'cairnly-runtime-bindings/structured';
import { formatToolLabel, type ToolLabelLocale } from 'cairnly-runtime-bindings/tool-labels';
import { isSubagentToolName } from 'cairnly-runtime-bindings/sub-agent';
import { splitPath, toolKindOf, toolPathArg } from '@/features/chat/components/message-bubble/tool-ui/tool-kind';

/**
 * How a subagent reads at a glance, whether it is a row in the transcript, an
 * avatar in the strip above the composer or a line in a hover card.
 */
export type AgentState = 'starting' | 'working' | 'waiting' | 'done' | 'stopped' | 'failed';

/** The spawn call whose result the subagent's own task is attached to (`subagent`, once `task`). */
export function isSpawnCall(call: Pick<ToolCallItem, 'name'>): boolean {
  return isSubagentToolName(call.name);
}

export function agentState(task: SubAgentTask | null, call?: Pick<ToolCallItem, 'state'> | null): AgentState {
  if (task) {
    switch (task.status) {
      case 'completed': return 'done';
      case 'error': return 'failed';
      case 'aborted': return 'stopped';
      case 'waiting_for_answer':
      case 'awaiting_parent': return 'waiting';
      default: return task.toolCalls.length === 0 && !task.text && !task.thinking ? 'starting' : 'working';
    }
  }
  switch (call?.state) {
    case 'completed': return 'done';
    case 'error': return 'failed';
    case 'aborted': return 'stopped';
    default: return 'starting';
  }
}

/** Still going: it shows in the strip and counts as working in a group's header. */
export function isAgentActive(state: AgentState): boolean {
  return state === 'starting' || state === 'working' || state === 'waiting';
}

function clamp(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/**
 * Context a brief opens with before it says what to do: where the repo is, that
 * it is read-only, which command to run. Not what the agent is *for*.
 */
const BRIEF_PREAMBLE = /^(?:(?:repo(?:sitory)?|worktree|project|workspace|working)\s+(?:root|dir(?:ectory)?|path)\b|read-only\b|(?:do not|don't|never)\b|use `?cd\b|all paths\b|you are\b|context\b)/i;

/** "- read the doc" and "2) read the doc" → "read the doc". */
const BRIEF_BULLET = /^(?:[-*•–—]|\d+[.)])\s+/;

/** "Task: read the doc" → "read the doc". */
const BRIEF_LABEL = /^(?:task|goal|objective|scope|mission)\s*[:—–-]\s*/i;

/** A brief's sentences. A line that only introduces what follows ("Scope (…):") is not one. */
function briefSentences(description: string): string[] {
  const lines = description.split('\n').map((line) => line.trim()).filter(Boolean);
  const text = lines
    .filter((line, index) => !(line.endsWith(':') && index < lines.length - 1))
    .join(' ')
    .replace(/\s+/g, ' ');
  if (!text) return [];
  return text.match(/.+?(?:[.!?]+(?=\s|$)|$)/g)?.map((sentence) => sentence.trim()).filter(Boolean) ?? [text];
}

/** The sentence that says what the agent is for: the first that is not context. */
function purposeIndex(sentences: readonly string[]): number {
  return Math.max(0, sentences.findIndex((sentence) => !BRIEF_PREAMBLE.test(sentence)));
}

/**
 * The name a subagent goes by. Its description is the whole brief, so a row
 * takes the first sentence that says what the agent is for ("AREA A — Python
 * daemon lifecycle package"), skipping the context a brief opens with (where
 * the repo is, that it is read-only). The whole description is the row's tooltip.
 */
export function subagentTitle(description: string, max = 64): string {
  const sentences = briefSentences(description);
  if (sentences.length === 0) return '';
  const sentence = sentences[purposeIndex(sentences)]!;
  return clamp(sentence.replace(/[`*]/g, '').replace(BRIEF_BULLET, '').replace(BRIEF_LABEL, '').replace(/[.!?]+$/, ''), max);
}

/** What the brief says after its title, without its context: the detail an opened row shows. */
export function subagentBrief(description: string): string {
  const sentences = briefSentences(description);
  return sentences
    .slice(purposeIndex(sentences) + 1)
    .filter((sentence) => !BRIEF_PREAMBLE.test(sentence))
    .join(' ');
}

/** The first line of a finished subagent's report, without its markdown. */
export function resultGist(output: string | undefined, max = 110): string {
  for (const raw of (output ?? '').split('\n')) {
    const line = raw.replace(/^[\s#>*\-\d.)]+/, '').replace(/[*_`]/g, '').trim();
    if (line) return clamp(line, max);
  }
  return '';
}

function descriptionOf(call: Pick<ToolCallItem, 'args'>): string {
  const args = call.args ?? '';
  try {
    const parsed = JSON.parse(args) as { description?: unknown };
    return typeof parsed?.description === 'string' ? parsed.description : '';
  } catch {
    // The arguments are still streaming: take the description as far as it has arrived.
    const partial = args.match(/"description"\s*:\s*"((?:[^"\\]|\\.)*)/)?.[1];
    if (partial === undefined) return '';
    try {
      return JSON.parse(`"${partial.replace(/\\$/, '')}"`) as string;
    } catch {
      return partial;
    }
  }
}

/**
 * What a subagent's face is drawn from. The spawn call's id is known from the
 * first token, before the subagent's own record exists, so the transcript's
 * row, the strip and the panels all draw the same face.
 */
export function agentSeed(
  task: Pick<SubAgentTask, 'parentToolCallId' | 'taskId'> | null | undefined,
  callId?: string,
): string {
  return task?.parentToolCallId ?? callId ?? task?.taskId ?? '';
}

/** What a subagent's latest call reads as: a command's description, else its verb and what it acted on. */
export function latestStepLabel(task: SubAgentTask, locale: ToolLabelLocale): string | null {
  const call = [...task.toolCalls].reverse().find((candidate) => candidate.state === 'started')
    ?? task.toolCalls[task.toolCalls.length - 1];
  if (!call) return null;
  const label = formatToolLabel(call.name, call.args, call.state, locale);
  if (!label.matched) return call.name;
  if (!label.arg) return label.verb;
  const kind = toolKindOf(call.name);
  if (kind === 'command') return label.arg;
  const path = kind === 'read' || kind === 'write' || kind === 'edit' || kind === 'list' ? toolPathArg(call.args) : null;
  return `${label.verb} ${path ? splitPath(path).base || path : label.arg}`;
}

export type AgentDetail =
  | { kind: 'step' | 'result' | 'error'; text: string }
  | { kind: 'status'; key: string };

const STATUS_KEYS: Partial<Record<SubAgentTask['status'], string>> = {
  waiting_for_connection: 'subagent_status_waiting_for_connection',
  retrying: 'subagent_status_retrying',
  compacting: 'subagent_status_compacting',
  awaiting_parent: 'subagent_status_awaiting_parent',
  waiting_for_answer: 'task_monitor_status_waiting_for_answer',
};

/** The one line a row shows after its title: the latest step while it works, the gist of the report once it is done. */
export function agentDetail(
  state: AgentState,
  task: SubAgentTask | null,
  call: Pick<ToolCallItem, 'output'> | null,
  locale: ToolLabelLocale,
): AgentDetail {
  if (task && STATUS_KEYS[task.status]) return { kind: 'status', key: STATUS_KEYS[task.status]! };
  switch (state) {
    case 'done': {
      const gist = resultGist(task?.output ?? call?.output);
      return gist ? { kind: 'result', text: gist } : { kind: 'status', key: 'subagent_state_done' };
    }
    case 'failed': {
      const line = (task?.error ?? call?.output ?? '').split('\n').find((candidate) => candidate.trim());
      return line ? { kind: 'error', text: clamp(line.trim(), 110) } : { kind: 'status', key: 'subagent_state_failed' };
    }
    case 'stopped': return { kind: 'status', key: 'subagent_state_stopped' };
    default: {
      const step = task ? latestStepLabel(task, locale) : null;
      if (step) return { kind: 'step', text: step };
      return { kind: 'status', key: task?.thinking ? 'subagent_detail_thinking' : 'subagent_detail_starting' };
    }
  }
}

/** One subagent of a delegation, as the transcript's rows and group header read it. */
export type AgentView = {
  callId: string;
  task: SubAgentTask | null;
  call: ToolCallItem;
  seed: string;
  /** The whole description: the tooltip and the top of the expanded view. */
  description: string;
  title: string;
  /** What the brief says beyond its title, for the expanded view; nothing when the title says it all. */
  brief: string;
  state: AgentState;
  detail: AgentDetail;
};

const NOT_REVIEWING: ReadonlySet<string> = new Set();

export function buildAgentViews(
  calls: readonly ToolCallItem[],
  tasks: readonly SubAgentTask[],
  locale: ToolLabelLocale,
  /** Spawn calls the auto reviewer is checking: they read "Reviewing" until the agent starts. */
  reviewing: ReadonlySet<string> = NOT_REVIEWING,
): AgentView[] {
  return calls.map((call) => {
    const task = tasks.find((candidate) => candidate.parentToolCallId === call.id) ?? null;
    const description = (task?.description.trim() || descriptionOf(call)).trim();
    const state = agentState(task, call);
    const title = subagentTitle(description);
    return {
      callId: call.id,
      task,
      call,
      seed: agentSeed(task, call.id),
      description,
      title,
      brief: subagentBrief(description),
      state,
      detail: state === 'starting' && reviewing.has(call.id)
        ? { kind: 'status', key: 'tool_reviewing' }
        : agentDetail(state, task, call, locale),
    };
  });
}

export type AgentCounts = Record<AgentState, number> & { total: number; active: number };

export function countAgents(states: readonly AgentState[]): AgentCounts {
  const counts: AgentCounts = { starting: 0, working: 0, waiting: 0, done: 0, stopped: 0, failed: 0, total: states.length, active: 0 };
  for (const state of states) {
    counts[state] += 1;
    if (isAgentActive(state)) counts.active += 1;
  }
  return counts;
}

/** The latest step among the agents still working: the last one with a call in flight, else the last that is active. */
export function latestActivity(views: readonly AgentView[]): string | null {
  const active = views.filter((view) => isAgentActive(view.state));
  const pick = [...active].reverse().find((view) => view.detail.kind === 'step') ?? null;
  return pick && pick.detail.kind === 'step' ? pick.detail.text : null;
}

/** When the delegation began and, once every agent has finished, ended. */
export function groupSpan(views: readonly AgentView[]): { startedAt: number | null; endedAt: number | null } {
  const starts = views.flatMap((view) => (view.task ? [view.task.startedAt] : []));
  const done = views.every((view) => !isAgentActive(view.state));
  const ends = views.flatMap((view) => (view.task?.completedAt != null ? [view.task.completedAt] : []));
  return {
    startedAt: starts.length ? Math.min(...starts) : null,
    endedAt: done && ends.length ? Math.max(...ends) : null,
  };
}

/**
 * The subagents the strip above the composer shows: those still going, and the
 * ones of the same wave that have finished since the first of them began, so
 * "3 working · 2 done" counts the whole fan-out. Nothing once none is going.
 */
export function stripAgents(tasks: readonly SubAgentTask[]): SubAgentTask[] {
  const going = tasks.filter((task) => isAgentActive(agentState(task, null)));
  if (going.length === 0) return [];
  const since = Math.min(...going.map((task) => task.startedAt));
  return tasks.filter((task) => isAgentActive(agentState(task, null)) || (task.completedAt ?? 0) >= since);
}
