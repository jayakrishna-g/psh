import type { SubAgentTask } from 'cairnly-runtime-bindings/structured';

/**
 * A subagent the runtime started asynchronously is announced under two ids:
 * the id the parent minted, under which the child's early reasoning and words
 * arrive, and the id the task manager gave the child, which carries the
 * description, the tool calls and the result. The first never ends, so it sat
 * in the list as a second, still "running" task of the same call, with no
 * description (the id showed in its place).
 *
 * A record that has no description, calls or result of its own, beside one of
 * the same parent call that has, is that echo. It is not listed; what it said
 * joins the real task's reasoning and words, in the order they happened. One
 * with no such sibling is a real task that has not got going yet, and stays.
 */
export function mergeSubAgentGhosts(tasks: readonly SubAgentTask[]): SubAgentTask[] {
  const isEcho = (task: SubAgentTask) => !task.description.trim()
    && task.toolCalls.length === 0 && !task.output && !task.error && task.completedAt == null
    && task.status !== 'completed';
  const real = new Map<string, SubAgentTask>();
  for (const task of tasks) {
    if (task.parentToolCallId && !isEcho(task) && !real.has(task.parentToolCallId)) real.set(task.parentToolCallId, task);
  }
  const echoes = new Map<string, SubAgentTask[]>();
  const kept: SubAgentTask[] = [];
  for (const task of tasks) {
    if (isEcho(task) && task.parentToolCallId && real.has(task.parentToolCallId)) {
      echoes.set(task.parentToolCallId, [...(echoes.get(task.parentToolCallId) ?? []), task]);
    } else {
      kept.push(task);
    }
  }
  return kept.map((task) => {
    const said = task.parentToolCallId ? echoes.get(task.parentToolCallId) : undefined;
    if (!said || real.get(task.parentToolCallId!) !== task) return task;
    const parts = [...said, task].sort((a, b) => a.startedAt - b.startedAt);
    return {
      ...task,
      thinking: parts.map((part) => part.thinking).join(''),
      text: parts.map((part) => part.text).join(''),
      startedAt: Math.min(...parts.map((part) => part.startedAt)),
    };
  });
}
