import type { BackgroundTask } from 'cairnly-runtime-bindings/stream-manager';
import type { InterruptedTask } from 'cairnly-runtime-bindings/types';
import { formatWorkDuration } from '../assistant-message-layout';

/** Seconds a command must run before its "Send to background" control
 * appears. Most commands finish well within this, and a control that flashes
 * for a few hundred milliseconds is noise rather than a choice. */
export const BACKGROUND_CONTROL_DELAY_MS = 3_000;

/** The automatic handoff is announced only once it is this close, so an
 * ordinary short command never shows a countdown. */
export const BACKGROUND_COUNTDOWN_WINDOW_S = 30;

/** What a handed-off `execute` card says about the shell it became. */
export type ExecuteBackgroundStatus =
  | { kind: 'pending' }
  | { kind: 'running'; elapsed: string }
  | { kind: 'finished' }
  | { kind: 'failed'; code: number }
  | { kind: 'stopped' }
  | { kind: 'interrupted'; stillRunning: boolean };

/** Map the shell's live snapshot to the card's status. A shell the card has
 * not seen a snapshot for yet (the poll has not reported it) is `pending`,
 * unless a Runtime restart interrupted it. */
export function executeBackgroundStatus(
  task: Pick<BackgroundTask, 'running' | 'stopped' | 'exit_code' | 'started_at'> | null,
  nowMs: number,
  interrupted?: Pick<InterruptedTask, 'still_running'> | null,
): ExecuteBackgroundStatus {
  if (!task) return interrupted ? { kind: 'interrupted', stillRunning: !!interrupted.still_running } : { kind: 'pending' };
  if (task.running) {
    const startedMs = task.started_at != null ? task.started_at * 1000 : nowMs;
    return { kind: 'running', elapsed: formatWorkDuration(Math.max(0, nowMs - startedMs)) };
  }
  if (task.stopped) return { kind: 'stopped' };
  if (task.exit_code != null && task.exit_code !== 0) return { kind: 'failed', code: task.exit_code };
  return { kind: 'finished' };
}

/** Whole seconds until the automatic handoff, or null when none is due soon. */
export function backgroundCountdownSeconds(backgroundAt: number | null | undefined, nowMs: number): number | null {
  if (backgroundAt == null || !Number.isFinite(backgroundAt)) return null;
  const remaining = Math.ceil(backgroundAt - nowMs / 1000);
  if (remaining > BACKGROUND_COUNTDOWN_WINDOW_S) return null;
  return Math.max(0, remaining);
}

/** The shell a handed-off call became. Shell IDs restart whenever the Runtime
 * rebuilds a chat's backend, so the shell must also have been started by this
 * tool call. Older Runtimes report no tool call and are matched by ID. */
export function findOwnBackgroundTask<T extends Pick<BackgroundTask, 'shell_id' | 'tool_call_id'>>(
  tasks: readonly T[] | undefined,
  shellId: string | null | undefined,
  toolCallId: string | null | undefined,
): T | null {
  if (!tasks || !shellId) return null;
  return tasks.find(task => task.shell_id === shellId
    && (task.tool_call_id == null || !toolCallId || task.tool_call_id === toolCallId)) ?? null;
}
