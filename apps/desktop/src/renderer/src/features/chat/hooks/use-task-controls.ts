import { useCallback, useRef, useState } from 'react';
import { desktopStreamManager, type DesktopChatTarget } from '@/lib/desktop-stream-manager';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { settle } from '@/lib/settle';

export type TaskAction = 'stop' | 'kill' | 'unwatch';

/**
 * The ways to act on one chat's background work: stop a subagent, kill a
 * background terminal, stop watching a task. One action runs at a time (a second
 * click while one is out is ignored); `isBusy` and `hasFailed` say which task and
 * which action, so a card can show its own button waiting and its own error.
 */
export function useTaskControls(workspaceId: string, chatId: string | null) {
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const pending = useRef(false);
  const run = useCallback(async (
    action: TaskAction,
    taskId: string,
    call: (target: DesktopChatTarget) => Promise<boolean>,
  ) => {
    if (!runtimeUrl || !chatId || pending.current) return false;
    const key = `${action}:${taskId}`;
    pending.current = true;
    setBusy(key);
    setFailed(null);
    const called = await settle(() => call({ workspaceId, chatId, runtimeUrl }));
    const done = called.ok && called.value;
    if (!done) setFailed(key);
    pending.current = false;
    setBusy(null);
    return done;
  }, [chatId, runtimeUrl, workspaceId]);
  return {
    canControl: Boolean(runtimeUrl && chatId),
    isBusy: (action: TaskAction, taskId: string) => busy === `${action}:${taskId}`,
    hasFailed: (action: TaskAction, taskId: string) => failed === `${action}:${taskId}`,
    stopAgent: useCallback((taskId: string) => run('stop', taskId, (target) => desktopStreamManager.stopTask(target, taskId)), [run]),
    killTerminal: useCallback((shellId: string) => run('kill', shellId, (target) => desktopStreamManager.killBackgroundTask(target, shellId)), [run]),
    stopWatching: useCallback((taskId: string) => run('unwatch', taskId, (target) => desktopStreamManager.cancelTaskMonitor(target, taskId)), [run]),
  };
}
