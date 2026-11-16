import { useEffect, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { DockviewApi } from 'dockview';
import type { DockSurfacePanelParams } from '@shared/surface-display-types';
import {
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  LoaderCircleIcon,
  PlusIcon,
  SquareTerminalIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/ui/collapsible';
import { Skeleton } from '@/ui/skeleton';
import { cn } from '@/lib/utils';
import { getElectronAPI } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import { useBackgroundTasks } from '@/features/chat/hooks/use-stream-state';
import {
  addTerminalPanel,
  focusMiniDockPanel,
  openBackgroundShellInPane,
} from './dock-actions';
import {
  terminalNavigationEntries,
  terminalPtyId,
  type TerminalTab,
} from './shell-navigation';

function snapshot(api: DockviewApi | null, paneId: string) {
  const active = api?.activePanel;
  return {
    activePanelId: active?.id,
    // Shells open as a selected task in the single Tasks panel.
    activeShellId:
      active?.api.component === 'tool-tasks'
        ? (active.params?.taskId as string | undefined)
        : undefined,
    tabs: (api?.panels ?? [])
      .filter((panel) => panel.api.component === 'tool-terminal')
      .map((panel): TerminalTab => {
        const params = panel.params as DockSurfacePanelParams;
        return {
          panelId: panel.id,
          ptyId: params.attachPtyId ?? terminalPtyId(paneId, panel.id),
          name: params.terminalName ?? panel.title ?? '',
        };
      }),
  };
}

export function ShellSidebar({
  paneId,
  workspaceId,
  chatId,
  api,
  active,
}: {
  paneId: string;
  workspaceId: string;
  chatId: string;
  api: DockviewApi | null;
  active: boolean;
}) {
  const { t } = useTranslation('chat');
  const tasks = useBackgroundTasks(workspaceId, chatId);
  const [dock, setDock] = useState(() => snapshot(api, paneId));
  useEffect(() => {
    const refresh = () =>
      setDock((previous) => {
        const next = snapshot(api, paneId);
        return JSON.stringify(previous) === JSON.stringify(next)
          ? previous
          : next;
      });
    refresh();
    // Parameter/title updates and moves between splits also change navigation.
    const listeners = [
      api?.onDidLayoutChange(refresh),
      api?.onDidActivePanelChange(refresh),
    ];
    return () => listeners.forEach((listener) => listener?.dispose());
  }, [api, paneId]);

  const queryClient = useQueryClient();
  const sessions = useQuery({
    queryKey: queryKeys.terminalSessions(workspaceId),
    queryFn: () => getElectronAPI().ptyList(workspaceId),
    enabled: active,
    retry: 1,
  });
  useEffect(() => {
    if (!active) return;
    // Query the owner after status changes: a killed PTY emits its last status
    // after deletion, whereas an exited/restartable session stays in the list.
    return getElectronAPI().onPtyStatus((_id, session) => {
      if (session.workspaceId === workspaceId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.terminalSessions(workspaceId),
        });
      }
    });
  }, [active, workspaceId, queryClient]);

  const terminals = terminalNavigationEntries(
    dock.tabs,
    sessions.data ?? [],
    workspaceId,
  );
  return (
    <div className="flex h-full min-h-0 flex-col" data-shell-navigation>
      <h3 className="secondary-sidebar-heading">{t('shells')}</h3>
      <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        <ShellGroup
          title={t('background_shells')}
          description={t('shells_created_by_agent')}
          count={tasks.length}
        >
          {tasks.length === 0 && (
            <p className="px-3 py-2 text-xs text-muted-foreground">
              {t('no_background_tasks')}
            </p>
          )}
          {tasks.map((task) => {
            const failed = task.exit_code != null && task.exit_code !== 0;
            const status = task.running
              ? t('status_running')
              : task.exit_code != null
                ? t('background_exit_code', { code: task.exit_code })
                : t('status_completed');
            const Icon = task.running
              ? LoaderCircleIcon
              : failed
                ? CircleAlertIcon
                : CheckIcon;
            return (
              <Button
                key={task.shell_id}
                variant="ghost"
                size="sm"
                data-shell-id={task.shell_id}
                aria-current={
                  dock.activeShellId === task.shell_id ? 'true' : undefined
                }
                title={`${task.command}\n${task.shell_id} · ${status}`}
                className={cn(
                  'h-auto min-h-7 w-full justify-start gap-2 px-2 py-1 text-xs font-normal',
                  dock.activeShellId === task.shell_id &&
                    'bg-accent text-accent-foreground',
                )}
                onClick={() => openBackgroundShellInPane(paneId, task.shell_id)}
              >
                <Icon
                  aria-hidden
                  className={cn(
                    'size-3.5 shrink-0',
                    task.running
                      ? 'animate-spin text-muted-foreground'
                      : failed
                        ? 'text-destructive'
                        : 'text-muted-foreground',
                  )}
                />
                <span className="terminal-text min-w-0 flex-1 truncate text-left font-mono">
                  {task.command || task.shell_id}
                </span>
                <span className="shrink-0 text-2xs text-muted-foreground">
                  {status}
                </span>
              </Button>
            );
          })}
        </ShellGroup>
        <ShellGroup
          title={t('terminals')}
          description={t('shells_created_by_user')}
          count={terminals.length}
          action={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t('new_terminal')}
              title={t('new_terminal')}
              disabled={!api}
              onClick={() => addTerminalPanel(paneId)}
            >
              <PlusIcon size="1em" aria-hidden />
            </Button>
          }
        >
          {sessions.isLoading && <Skeleton className="mx-3 my-2 h-4" />}
          {sessions.isError && (
            <div
              role="alert"
              className="px-3 py-2 text-xs text-muted-foreground"
            >
              {t('terminals_load_failed')}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void sessions.refetch()}
              >
                {t('retry')}
              </Button>
            </div>
          )}
          {!sessions.isLoading &&
            !sessions.isError &&
            terminals.length === 0 && (
              <p className="px-3 py-2 text-xs text-muted-foreground">
                {t('no_user_terminals')}
              </p>
            )}
          {terminals.map((entry, index) => {
            const session = entry.session;
            const name = session?.name || entry.name || t('terminal');
            const status = !entry.panelId
              ? t('terminal_detached')
              : session?.status === 'exited'
                ? t('terminal_exited')
                : '';
            return (
              <Button
                key={entry.ptyId}
                variant="ghost"
                size="sm"
                data-terminal-id={entry.ptyId}
                aria-current={
                  dock.activePanelId === entry.panelId ? 'true' : undefined
                }
                title={[name, session?.title, session?.cwd, status]
                  .filter(Boolean)
                  .join('\n')}
                className={cn(
                  'h-auto min-h-7 w-full justify-start gap-2 px-2 py-1 text-xs font-normal',
                  dock.activePanelId === entry.panelId &&
                    'bg-accent text-accent-foreground',
                )}
                onClick={() => {
                  if (entry.panelId) focusMiniDockPanel(paneId, entry.panelId);
                  else
                    addTerminalPanel(paneId, {
                      attachPtyId: entry.ptyId,
                      terminalName: name,
                    });
                }}
              >
                <SquareTerminalIcon
                  aria-hidden
                  className="size-3.5 shrink-0 text-muted-foreground"
                />
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1 truncate text-left">
                  {name}
                </span>
                {status && (
                  <span className="shrink-0 text-2xs text-muted-foreground">
                    {status}
                  </span>
                )}
              </Button>
            );
          })}
        </ShellGroup>
      </div>
    </div>
  );
}

function ShellGroup({
  title,
  description,
  count,
  action,
  children,
}: {
  title: string;
  description: string;
  count: number;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Collapsible defaultOpen className="mb-2" data-shell-group={title}>
      <div className="flex min-w-0 items-center gap-1 pr-1">
        <CollapsibleTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="group h-7 min-w-0 flex-1 justify-start gap-1 px-1 text-xs"
            />
          }
        >
          <ChevronRightIcon
            aria-hidden
            className="size-3 shrink-0 group-data-panel-open:rotate-90"
          />
          <span className="truncate">{title}</span>
          <span className="ml-auto text-2xs font-normal tabular-nums text-muted-foreground">
            {count}
          </span>
        </CollapsibleTrigger>
        {action}
      </div>
      <CollapsibleContent>
        <p className="px-3 pb-1 text-2xs text-muted-foreground">
          {description}
        </p>
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}
