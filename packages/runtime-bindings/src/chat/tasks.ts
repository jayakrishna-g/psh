import type { BackgroundTaskRecord, InterruptedTask, TaskMonitor } from '../core/types.js';
import type { SubAgentTask } from './structured.js';

export type ChatTaskStatus = Exclude<SubAgentTask['status'], 'error' | 'aborted'> | 'failed' | 'cancelled' | 'stopped' | 'unavailable' | 'interrupted';

/** A UI projection of Runtime-owned work; the source records retain their lifecycle. */
export type ChatTask = {
  taskId: string;
  kind: 'shell' | 'subagent';
  description: string;
  status: ChatTaskStatus;
  monitored: boolean;
  monitor?: TaskMonitor;
  shell?: BackgroundTaskRecord;
  subagent?: SubAgentTask;
  /** Work an earlier Runtime process was running when it stopped. */
  interrupted?: InterruptedTask;
  startedAt: number;
};

export function getChatTasks(
  shells: readonly BackgroundTaskRecord[], children: readonly SubAgentTask[], monitors: readonly TaskMonitor[],
  interrupted: readonly InterruptedTask[] = [],
): ChatTask[] {
  const watches = new Map(monitors.map(monitor => [monitor.task_id, monitor]));
  const tasks = new Map<string, ChatTask>();
  for (const task of interrupted) {
    // Keyed apart from live work: a restarted backend reuses shell IDs.
    tasks.set(`restart:${task.tool_call_id ?? task.task_id}`, {
      taskId: task.task_id, kind: task.kind, description: task.label || task.task_id,
      status: 'interrupted', interrupted: task, startedAt: (task.started_at ?? 0) * 1000, monitored: false,
    });
  }
  for (const shell of shells) {
    tasks.set(shell.shell_id, {
      taskId: shell.shell_id, kind: 'shell',
      description: shell.description?.trim() || watches.get(shell.shell_id)?.label || shell.command || shell.shell_id,
      status: shell.running || shell.exit_code == null && !shell.stopped ? 'running' : shell.stopped ? 'stopped' : shell.exit_code === 0 ? 'completed' : 'failed',
      shell, startedAt: (shell.started_at ?? 0) * 1000, monitored: false,
    });
  }
  for (const child of children) {
    // A window open across the restart still holds the child, settled as
    // aborted; the restart record says what really happened to it.
    const restartKey = `restart:${child.parentToolCallId}`;
    const lost = child.status === 'aborted' && child.parentToolCallId ? tasks.get(restartKey) : undefined;
    if (lost?.kind === 'subagent') tasks.delete(restartKey);
    tasks.set(child.taskId, {
      taskId: child.taskId, kind: 'subagent',
      description: child.description?.trim() || watches.get(child.taskId)?.label || child.taskId,
      status: lost?.kind === 'subagent' ? 'interrupted'
        : child.status === 'error' ? 'failed' : child.status === 'aborted' ? 'cancelled' : child.status,
      subagent: child, startedAt: child.startedAt, monitored: false,
      ...(lost?.kind === 'subagent' ? { interrupted: lost.interrupted } : {}),
    });
  }
  for (const monitor of monitors) {
    const task = tasks.get(monitor.task_id) ?? {
      taskId: monitor.task_id, kind: monitor.kind, description: monitor.label,
      status: monitor.status === 'unsubscribed' ? 'unavailable' : monitor.status as ChatTaskStatus,
      startedAt: 0, monitored: false,
    };
    if (monitor.status === 'waiting_for_answer' && task.status === 'running') task.status = 'waiting_for_answer';
    task.monitor = monitor;
    task.monitored = monitor.listening || Boolean(monitor.pending_event);
    tasks.set(task.taskId, task);
  }
  return [...tasks.values()].sort((a, b) => a.startedAt - b.startedAt);
}

export function isActiveTask(task: ChatTask): boolean {
  return !['completed', 'failed', 'cancelled', 'stopped', 'unavailable', 'interrupted'].includes(task.status) || Boolean(task.monitor?.pending_event);
}
