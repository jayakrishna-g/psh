// API client for the runtime's native scheduler endpoints (/api/scheduler/*).
//
// Every call goes through `runtimeJson`, the shared HTTP boundary, rather than
// raw `fetch`. That boundary carries the identity headers and auth token, and
// parses the runtime's error envelope into a RuntimeError -- none of which a
// bare fetch gets. A guard test (desktop-fetch.test.mts) enforces it: only the
// transport boundary itself may capture native fetch.

import { runtimeJson } from 'cairnly-runtime-bindings/api';

import type {
  ScheduledTask,
  ScheduledTaskRun,
  CreateTaskBody,
  UpdateTaskBody,
} from './types';

const SCHEDULER = '/api/scheduler';

/** The runtime URL is absent while a workspace is reconnecting; failing here
 *  names the cause instead of letting a request go out to a bare path. */
function requireRuntime(runtimeUrl: string): string {
  if (!runtimeUrl) {
    throw new Error('Runtime URL is missing — reconnect the workspace and retry.');
  }
  return runtimeUrl;
}

// ─── Tasks ──────────────────────────────────────────────────────────────────

/** Next fire times for an unsaved schedule, so the form can show what a
 *  schedule means before it is committed. Returns [] when the runtime is too
 *  old to serve the endpoint — a preview is never worth an error. */
export async function previewRuns(
  runtimeUrl: string,
  body: Pick<
    CreateTaskBody,
    'schedule_type' | 'interval_seconds' | 'cron_expression' | 'execute_at' | 'timezone'
  >,
): Promise<string[]> {
  try {
    const data = await runtimeJson<{ upcoming?: string[] }>(
      requireRuntime(runtimeUrl),
      `${SCHEDULER}/preview`,
      { method: 'POST', body },
    );
    return data?.upcoming ?? [];
  } catch {
    return [];
  }
}

export async function listTasks(
  runtimeUrl: string,
  workspaceId?: string,
): Promise<ScheduledTask[]> {
  const qs = workspaceId
    ? `?workspace_id=${encodeURIComponent(workspaceId)}`
    : '';
  return runtimeJson<ScheduledTask[]>(
    requireRuntime(runtimeUrl),
    `${SCHEDULER}/tasks${qs}`,
  );
}

export async function getTask(
  runtimeUrl: string,
  taskId: string,
): Promise<ScheduledTask> {
  return runtimeJson<ScheduledTask>(
    requireRuntime(runtimeUrl),
    `${SCHEDULER}/tasks/${taskId}`,
  );
}

export async function createTask(
  runtimeUrl: string,
  body: CreateTaskBody,
): Promise<ScheduledTask> {
  return runtimeJson<ScheduledTask>(
    requireRuntime(runtimeUrl),
    `${SCHEDULER}/tasks`,
    { method: 'POST', body },
  );
}

export async function updateTask(
  runtimeUrl: string,
  taskId: string,
  body: UpdateTaskBody,
): Promise<ScheduledTask> {
  return runtimeJson<ScheduledTask>(
    requireRuntime(runtimeUrl),
    `${SCHEDULER}/tasks/${taskId}`,
    { method: 'PATCH', body },
  );
}

export async function deleteTask(
  runtimeUrl: string,
  taskId: string,
  /** Also delete the chats the task's runs created. Off unless asked for:
   *  those chats are a record of work that outlives the schedule. */
  deleteChats = false,
): Promise<void> {
  const query = deleteChats ? '?delete_chats=true' : '';
  await runtimeJson<void>(
    requireRuntime(runtimeUrl),
    `${SCHEDULER}/tasks/${taskId}${query}`,
    { method: 'DELETE' },
  );
}

export async function pauseTask(
  runtimeUrl: string,
  taskId: string,
): Promise<ScheduledTask> {
  return runtimeJson<ScheduledTask>(
    requireRuntime(runtimeUrl),
    `${SCHEDULER}/tasks/${taskId}/pause`,
    { method: 'POST' },
  );
}

export async function resumeTask(
  runtimeUrl: string,
  taskId: string,
): Promise<ScheduledTask> {
  return runtimeJson<ScheduledTask>(
    requireRuntime(runtimeUrl),
    `${SCHEDULER}/tasks/${taskId}/resume`,
    { method: 'POST' },
  );
}

/** Trigger an immediate out-of-schedule run. */
export async function runTask(
  runtimeUrl: string,
  taskId: string,
): Promise<void> {
  await runtimeJson<void>(
    requireRuntime(runtimeUrl),
    `${SCHEDULER}/tasks/${taskId}/run`,
    { method: 'POST' },
  );
}

// ─── Run history ────────────────────────────────────────────────────────────

/** Recent runs across every task in a workspace, newest first. One request
 *  rather than one per task — the sidebar needs each run's outcome. */
export async function listWorkspaceRuns(
  runtimeUrl: string,
  workspaceId: string,
): Promise<ScheduledTaskRun[]> {
  return runtimeJson<ScheduledTaskRun[]>(
    requireRuntime(runtimeUrl),
    `${SCHEDULER}/runs?workspace_id=${encodeURIComponent(workspaceId)}`,
  );
}

export async function listRuns(
  runtimeUrl: string,
  taskId: string,
): Promise<ScheduledTaskRun[]> {
  return runtimeJson<ScheduledTaskRun[]>(
    requireRuntime(runtimeUrl),
    `${SCHEDULER}/tasks/${taskId}/runs`,
  );
}
