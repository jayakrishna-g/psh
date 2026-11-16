import { useQuery, useQueries, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  listTasks,
  getTask,
  createTask,
  updateTask,
  deleteTask,
  pauseTask,
  resumeTask,
  runTask,
  listRuns,
  listWorkspaceRuns,
} from './api';
import type { CreateTaskBody, ScheduledTaskRun, UpdateTaskBody } from './types';

// ─── Query keys ──────────────────────────────────────────────────────────────

export const schedulerKeys = {
  tasks: (runtimeUrl: string) => ['scheduler', 'tasks', runtimeUrl] as const,
  task: (runtimeUrl: string, taskId: string) =>
    ['scheduler', 'task', runtimeUrl, taskId] as const,
  runs: (runtimeUrl: string, taskId: string) =>
    ['scheduler', 'runs', runtimeUrl, taskId] as const,
  workspaceRuns: (runtimeUrl: string, workspaceId: string) =>
    ['scheduler', 'workspaceRuns', runtimeUrl, workspaceId] as const,
};

// ─── Queries ─────────────────────────────────────────────────────────────────

export function useScheduledTasks(runtimeUrl: string) {
  return useQuery({
    queryKey: schedulerKeys.tasks(runtimeUrl),
    queryFn: () => listTasks(runtimeUrl),
    enabled: !!runtimeUrl,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

export function useScheduledTask(runtimeUrl: string, taskId: string | null) {
  return useQuery({
    queryKey: schedulerKeys.task(runtimeUrl, taskId ?? ''),
    queryFn: () => getTask(runtimeUrl, taskId!),
    enabled: !!runtimeUrl && !!taskId,
    staleTime: 15_000,
  });
}

export function useTaskRuns(runtimeUrl: string, taskId: string | null) {
  return useQuery({
    queryKey: schedulerKeys.runs(runtimeUrl, taskId ?? ''),
    queryFn: () => listRuns(runtimeUrl, taskId!),
    enabled: !!runtimeUrl && !!taskId,
    staleTime: 10_000,
    refetchInterval: 30_000,
  });
}

export function useWorkspaceRunOutcomes(
  runtimeUrl: string | null,
  workspaceId: string,
  enabled: boolean,
) {
  return useQuery({
    queryKey: schedulerKeys.workspaceRuns(runtimeUrl ?? '', workspaceId),
    queryFn: () => listWorkspaceRuns(runtimeUrl!, workspaceId),
    enabled: !!runtimeUrl && !!workspaceId && enabled,
    staleTime: 10_000,
    select: (runs: ScheduledTaskRun[]) => {
      const byChat = new Map<string, ScheduledTaskRun['outcome']>();
      for (const run of runs) if (run.chat_id) byChat.set(run.chat_id, run.outcome);
      return byChat;
    },
  });
}

export function useRunsForWorkspaces(
  runtimeUrl: string | null,
  workspaceIds: string[],
  enabled: boolean,
) {
  const results = useQueries({
    queries: workspaceIds.map((workspaceId) => ({
      queryKey: schedulerKeys.workspaceRuns(runtimeUrl ?? '', workspaceId),
      queryFn: () => listWorkspaceRuns(runtimeUrl!, workspaceId),
      enabled: !!runtimeUrl && enabled,
      staleTime: 10_000,
    })),
  });
  const runs: ScheduledTaskRun[] = [];
  for (const result of results) {
    if (result.data) runs.push(...result.data);
  }
  return {
    runs,
    isLoading: results.some((r) => r.isLoading),
  };
}

// ─── Mutations ───────────────────────────────────────────────────────────────

function useInvalidateScheduler() {
  const queryClient = useQueryClient();
  return () => void queryClient.invalidateQueries({ queryKey: ['scheduler'] });
}

export function useCreateTask(runtimeUrl: string) {
  const invalidate = useInvalidateScheduler();
  return useMutation({
    mutationFn: (body: CreateTaskBody) => createTask(runtimeUrl, body),
    onSuccess: invalidate,
  });
}

export function useUpdateTask(runtimeUrl: string) {
  const invalidate = useInvalidateScheduler();
  return useMutation({
    mutationFn: ({ taskId, body }: { taskId: string; body: UpdateTaskBody }) =>
      updateTask(runtimeUrl, taskId, body),
    onSuccess: invalidate,
  });
}

export function useDeleteTask(runtimeUrl: string) {
  const invalidate = useInvalidateScheduler();
  return useMutation({
    mutationFn: ({ taskId, deleteChats }: { taskId: string; deleteChats?: boolean }) =>
      deleteTask(runtimeUrl, taskId, deleteChats),
    onSuccess: invalidate,
  });
}

export function usePauseTask(runtimeUrl: string) {
  const invalidate = useInvalidateScheduler();
  return useMutation({
    mutationFn: (taskId: string) => pauseTask(runtimeUrl, taskId),
    onSuccess: invalidate,
  });
}

export function useResumeTask(runtimeUrl: string) {
  const invalidate = useInvalidateScheduler();
  return useMutation({
    mutationFn: (taskId: string) => resumeTask(runtimeUrl, taskId),
    onSuccess: invalidate,
  });
}

export function useRunTask(runtimeUrl: string) {
  const invalidate = useInvalidateScheduler();
  return useMutation({
    mutationFn: (taskId: string) => runTask(runtimeUrl, taskId),
    onSuccess: invalidate,
  });
}
