import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RadioIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import { desktopStreamManager } from '@/lib/desktop-stream-manager';
import type { TaskMonitor } from 'cairnly-runtime-bindings/types';
import { settle } from '@/lib/settle';

/** Watching is task metadata, displayed alongside output after one click. */
export function TaskMonitorDetails({ monitor, taskDescription, workspaceId, chatId, runtimeUrl }: {
  monitor: TaskMonitor; taskDescription: string; workspaceId: string; chatId: string; runtimeUrl: string | null;
}) {
  const { t } = useTranslation('chat');
  const { stopping, error, stop } = useTaskMonitor(monitor, workspaceId, chatId, runtimeUrl);
  return <div data-task-monitor-details={monitor.task_id}>
    <div className="flex flex-col gap-1 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
      <div className="flex flex-wrap items-center gap-2">
        <RadioIcon size="1em" aria-hidden />
        <span>{t(monitor.pending_event ? 'task_monitor_status_notifying' : monitor.listening ? 'tasks_monitoring'
          : monitor.status === 'unsubscribed' ? 'task_monitor_status_unsubscribed' : 'tasks_monitoring_finished')}</span>
        {monitor.listening && <Button variant="ghost" size="xs" className="ml-auto" data-task-monitor-stop
          onClick={stop} disabled={stopping || !runtimeUrl}>{t('task_monitor_stop')}</Button>}
      </div>
      {monitor.label !== taskDescription && <p className="wrap-break-word">{monitor.label}</p>}
      <p>{t('task_monitor_on_exit')}</p>
      {monitor.summary && <p className="wrap-break-word">{monitor.summary}</p>}
      {error && monitor.listening && <p role="alert" className="text-destructive">{t('task_monitor_stop_error')}</p>}
    </div>
  </div>;
}

function useTaskMonitor(monitor: TaskMonitor, workspaceId: string, chatId: string, runtimeUrl: string | null) {
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState(false);
  const stop = async () => {
    if (!runtimeUrl || stopping) return;
    setStopping(true);
    setError(false);
    const cancelled = await settle(() => desktopStreamManager.cancelTaskMonitor({ workspaceId, chatId, runtimeUrl }, monitor.task_id));
    if (!cancelled.ok || !cancelled.value) setError(true);
    setStopping(false);
  };
  return { stopping, error, stop };
}
