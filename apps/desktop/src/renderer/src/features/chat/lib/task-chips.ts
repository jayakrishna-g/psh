import { isActiveTask, type ChatTask } from 'cairnly-runtime-bindings/structured';
import { lastOutputLines } from '@/features/chat/components/message-bubble/tool-ui/tool-kind';

/** How a background terminal reads at a glance; the same words as a subagent's states where they overlap. */
export type TerminalState = 'running' | 'done' | 'failed' | 'stopped';

export function terminalState(task: Pick<ChatTask, 'status'>): TerminalState {
  switch (task.status) {
    case 'completed': return 'done';
    case 'failed': return 'failed';
    case 'stopped':
    case 'cancelled': return 'stopped';
    default: return 'running';
  }
}

/** Commands still running for this chat: the terminals the strip above the composer shows. */
export function stripTerminals(tasks: readonly ChatTask[]): ChatTask[] {
  return tasks.filter((task) => task.kind === 'shell' && Boolean(task.shell) && isActiveTask(task));
}

/**
 * Watches with nothing of their own to show: the agent waits on a task whose
 * record is gone (after a restart, say). A watch on a terminal or a subagent
 * is a badge on that terminal's chip or that agent's face instead.
 */
export function stripOrphanWatches(tasks: readonly ChatTask[]): ChatTask[] {
  return tasks.filter((task) => task.monitored && !task.shell && !task.subagent && isActiveTask(task));
}

/** What a terminal is called: what it was asked to do, else the command itself. */
export function terminalTitle(task: Pick<ChatTask, 'description' | 'shell'>): string {
  const title = (task.shell?.description ?? '').trim() || task.description.trim() || (task.shell?.command ?? '').trim();
  return title.split('\n')[0]!.trim();
}

/** The command, when the title is a description and so does not already say it. */
export function terminalCommand(task: Pick<ChatTask, 'description' | 'shell'>): string | null {
  const command = (task.shell?.command ?? '').trim();
  if (!command) return null;
  const title = terminalTitle(task);
  return command.split('\n')[0]!.trim() === title ? null : command;
}

/** The last few lines the process printed, without its colours and redraws. */
export function outputTail(output: string | undefined, lines = 2): string[] {
  return lastOutputLines(output, lines);
}
