import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ui/select';
import { StatusDot } from '@/ui/status';
import { cn } from '@/lib/utils';
import { formatBytes } from '@/lib/format-bytes';
import {
  getElectronAPI,
  type LaunchLogFile,
  type RuntimeManagerInstance,
  type RuntimeManagerLogFile,
  type RuntimeManagerLogKind,
} from '@/lib/rpc';
import { SectionHeading } from '@/features/settings/components/settings-primitives';
import { LogViewer, type LogFileContent } from '@/features/settings/components/runtime/LogViewer';
import {
  clientLabel,
  RUNTIME_MANAGER_QUERY_KEY,
} from '@/features/settings/components/runtime/RuntimeManagerSection';

/** The desktop app's log, or one of a runtime instance's logs by its file name. */
type LogSelection = { source: 'desktop' } | { source: 'runtime'; log: string };

/** Which runtime instance's logs to open, from Settings → Runtime. */
export type LogsTarget = { instanceId: string | null };

const FOLLOW_INTERVAL_MS = 2_000;
const RUNTIME_LOG = 'runtime.log';

const KIND_LABEL: Record<RuntimeManagerLogKind, string> = {
  runtime: 'runtime_log',
  server: 'server_log',
  access: 'access_log',
  onboarding: 'onboarding_log',
  lazy: 'lazy_install_log',
};

type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * Settings → Logs: the desktop app's log and every log of each runtime
 * instance on this computer, the runtime's own and any a feature writes
 * (`<name>.log`), listed on the left and read on the right.
 */
export function LogsSection({ initialTarget }: { initialTarget: LogsTarget | null }) {
  const { t, i18n } = useTranslation('settings');
  const [selection, setSelection] = useState<LogSelection>(
    initialTarget ? { source: 'runtime', log: RUNTIME_LOG } : { source: 'desktop' },
  );
  const [instanceId, setInstanceId] = useState<string | null>(initialTarget?.instanceId ?? null);
  // An earlier launch's (or runtime start's) file; null for the one running now.
  const [fileName, setFileName] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);

  useEffect(() => {
    if (!initialTarget) return;
    setSelection({ source: 'runtime', log: RUNTIME_LOG });
    setInstanceId(initialTarget.instanceId);
  }, [initialTarget]);

  const instancesQuery = useQuery({
    queryKey: RUNTIME_MANAGER_QUERY_KEY,
    queryFn: () => getElectronAPI().listRuntimeManagerInstances(),
    staleTime: 5_000,
  });
  const hostQuery = useQuery({
    queryKey: [...RUNTIME_MANAGER_QUERY_KEY, 'host'],
    queryFn: () => getElectronAPI().getRuntimeHostOverview(),
    staleTime: 5_000,
  });
  const desktopFilesQuery = useQuery({
    queryKey: [...RUNTIME_MANAGER_QUERY_KEY, 'log-files', 'desktop'],
    queryFn: () => getElectronAPI().listDesktopLogFiles(),
    staleTime: 10_000,
  });
  const instances = useMemo(() => instancesQuery.data?.instances ?? [], [instancesQuery.data]);
  const runtimeUrl = hostQuery.data?.runtime.runtimeUrl ?? null;
  // This app's runtime first, then any running one.
  const defaultInstance = instances.find((instance) => runtimeUrl && instance.runtimeUrl === runtimeUrl)
    ?? instances.find((instance) => instance.status === 'running')
    ?? instances[0]
    ?? null;
  const instance = instances.find((candidate) => candidate.id === instanceId) ?? defaultInstance;
  const runtimeLogs = useMemo(() => (instance?.logs ?? []).filter((log) => log.exists), [instance]);

  // Another runtime may not have the log that was open: fall back to its runtime.log.
  const selectedRuntimeLog = selection.source === 'runtime'
    ? runtimeLogs.find((log) => log.fileName === selection.log)
      ?? runtimeLogs.find((log) => log.fileName === RUNTIME_LOG)
      ?? runtimeLogs[0]
      ?? null
    : null;
  const isRuntimeSource = selection.source === 'runtime';
  const logKey = isRuntimeSource ? `${instance?.id ?? ''}/${selectedRuntimeLog?.fileName ?? ''}` : 'desktop';
  const runtimeReady = Boolean(instance && selectedRuntimeLog);

  // Each launch (desktop) or start (runtime) has its own file.
  const runtimeFilesQuery = useQuery({
    queryKey: [...RUNTIME_MANAGER_QUERY_KEY, 'log-files', 'runtime', logKey],
    queryFn: () => getElectronAPI().listRuntimeLogFiles(instance!.id, selectedRuntimeLog!.fileName),
    enabled: isRuntimeSource && runtimeReady && selectedRuntimeLog?.perStart === true,
    staleTime: 10_000,
  });
  const files = (isRuntimeSource ? runtimeFilesQuery.data : desktopFilesQuery.data) ?? [];

  // Another log starts on its file of the running launch.
  useEffect(() => {
    setFileName(null);
  }, [logKey]);

  const viewingCurrent = fileName === null || files.find((file) => file.fileName === fileName)?.current === true;
  const canFollow = viewingCurrent && (isRuntimeSource ? instance?.status === 'running' : true);

  const logQuery = useQuery<LogFileContent>({
    queryKey: [...RUNTIME_MANAGER_QUERY_KEY, 'log', logKey, fileName],
    queryFn: () => (isRuntimeSource
      ? getElectronAPI().readRuntimeManagerLog(instance!.id, selectedRuntimeLog!.fileName, fileName ?? undefined)
      : getElectronAPI().readRuntimeManagerElectronLog(fileName ?? undefined)),
    enabled: !isRuntimeSource || runtimeReady,
    staleTime: 1_000,
    refetchInterval: follow && canFollow ? FOLLOW_INTERVAL_MS : false,
  });

  // A new file starts at its newest entries, following them when it can grow.
  useEffect(() => {
    setFollow(canFollow);
  }, [logKey, fileName, canFollow]);

  const previousIndex = files.findIndex((file) => !file.current && file.startsLaunch);
  const desktopMain = desktopFilesQuery.data?.find((file) => file.current) ?? null;
  const title = isRuntimeSource
    ? selectedRuntimeLog ? runtimeLogLabel(selectedRuntimeLog, t) : t('logs_runtime_none')
    : t('logs_desktop_app');

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <SectionHeading title={t('logs_title')} description={t('logs_desc')} parentGap={16} />

      <div className="flex min-h-0 flex-1 gap-4">
        <nav
          aria-label={t('logs_source')}
          className="flex w-64 shrink-0 flex-col overflow-y-auto rounded-xl border border-border/60 bg-card/40 shadow-xs py-2"
        >
          <LogGroup title={t('logs_group_desktop')}>
            <LogItem
              label={t('logs_desktop_app')}
              detail={desktopMain ? `${desktopMain.fileName} · ${formatBytes(desktopMain.size)}` : 'main.log'}
              active={!isRuntimeSource}
              onSelect={() => setSelection({ source: 'desktop' })}
            />
          </LogGroup>

          <LogGroup title={t('logs_group_runtime')} className="border-t border-border/40 pt-2">
            <div className="px-2 pb-1">
              <Select value={instance?.id ?? ''} onValueChange={setInstanceId} disabled={instances.length === 0}>
                <SelectTrigger className="h-8 w-full text-xs" aria-label={t('logs_instance')}>
                  {/* The column is narrow: the closed picker drops the "This app" note the list shows. */}
                  <SelectValue placeholder={instancesQuery.isLoading ? t('checking') : t('runtime_no_instances')}>
                    {instance ? <InstanceOption instance={instance} isThisApp={false} /> : null}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {instances.map((candidate) => (
                    <SelectItem key={candidate.id} value={candidate.id} className="text-xs">
                      <InstanceOption instance={candidate} isThisApp={Boolean(runtimeUrl) && candidate.runtimeUrl === runtimeUrl} />
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {runtimeLogs.length === 0 ? (
              <p className="px-4 py-1.5 text-xs text-muted-foreground">
                {instance ? t('logs_runtime_none') : t('runtime_no_instances')}
              </p>
            ) : runtimeLogs.map((log) => (
              <LogItem
                key={log.fileName}
                label={runtimeLogLabel(log, t)}
                detail={log.size === null ? log.fileName : `${log.fileName} · ${formatBytes(log.size)}`}
                active={isRuntimeSource && selectedRuntimeLog?.fileName === log.fileName}
                onSelect={() => setSelection({ source: 'runtime', log: log.fileName })}
              />
            ))}
          </LogGroup>
        </nav>

        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <div className="flex min-h-8 flex-wrap items-center gap-3">
            <h3 className="min-w-0 truncate text-sm font-medium">{title}</h3>
            {files.length > 1 ? (
              <Select
                value={fileName ?? files.find((file) => file.current)?.fileName ?? ''}
                onValueChange={(next) => setFileName(files.find((file) => file.fileName === next)?.current ? null : next)}
              >
                <SelectTrigger className="ml-auto h-8 w-auto min-w-56 text-xs" aria-label={t('logs_file')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {files.map((file, index) => (
                    <SelectItem key={file.fileName} value={file.fileName} className="text-xs">
                      {launchFileLabel(file, index === previousIndex, isRuntimeSource ? 'start' : 'launch', i18n.language, t)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
          </div>

          {isRuntimeSource && !runtimeReady ? (
            <div className="flex min-h-80 flex-1 items-center justify-center rounded-xl border border-border/60 bg-card/40 shadow-xs text-xs text-muted-foreground">
              {instance ? t('logs_runtime_none') : t('runtime_no_instances')}
            </div>
          ) : (
            <LogViewer
              className="min-h-80 flex-1"
              content={logQuery.data}
              loading={logQuery.isLoading && logQuery.fetchStatus !== 'idle'}
              error={logQuery.error}
              fetching={logQuery.isFetching}
              follow={follow && canFollow}
              canFollow={canFollow}
              onFollowChange={setFollow}
              onRefresh={() => {
                void logQuery.refetch();
                void (isRuntimeSource ? runtimeFilesQuery : desktopFilesQuery).refetch();
                void instancesQuery.refetch();
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function LogGroup({ title, className, children }: { title: string; className?: string; children: ReactNode }) {
  return (
    <div className={cn('flex flex-col gap-0.5 pb-2', className)}>
      <div className="px-4 py-1 text-xs font-medium text-muted-foreground">{title}</div>
      {children}
    </div>
  );
}

function LogItem({ label, detail, active, onSelect }: {
  label: string;
  detail: string;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={active ? 'true' : undefined}
      className={cn(
        'mx-2 flex min-w-0 flex-col rounded-md px-2 py-1.5 text-left transition-colors',
        active ? 'state-selected' : 'hover:bg-hover',
      )}
      onClick={onSelect}
    >
      <span className={cn('truncate text-sm', active ? 'font-medium text-foreground' : 'text-foreground/80')}>{label}</span>
      <span className="truncate font-mono text-xs text-muted-foreground">{detail}</span>
    </button>
  );
}

/** The runtime's own logs by what they hold; a feature's log by its name (`mcp-pool.log` → `mcp-pool`). */
function runtimeLogLabel(log: RuntimeManagerLogFile, t: Translate): string {
  return log.kind ? t(KIND_LABEL[log.kind]) : log.fileName.replace(/\.log$/, '');
}

/** `Previous launch · Oct 10, 01:15 · v26.1009.2 · 3.4 MB`, or `This start …` for a runtime. */
function launchFileLabel(
  file: LaunchLogFile,
  isPrevious: boolean,
  unit: 'launch' | 'start',
  locale: string,
  t: (key: string) => string,
): string {
  const title = file.current
    ? t(unit === 'launch' ? 'logs_file_this_launch' : 'logs_file_this_start')
    : isPrevious
      ? t(unit === 'launch' ? 'logs_file_previous_launch' : 'logs_file_previous_start')
      : file.startsLaunch ? null : t('logs_file_continued');
  const when = file.startedAt === null
    ? null
    : new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      .format(file.startedAt);
  return [title, when, file.version ? `v${file.version}` : null, formatBytes(file.size)]
    .filter(Boolean)
    .join(' · ');
}

function InstanceOption({ instance, isThisApp }: { instance: RuntimeManagerInstance; isThisApp: boolean }) {
  const { t } = useTranslation('settings');
  return (
    <span className="flex min-w-0 items-center gap-2">
      <StatusDot tone={instance.status === 'running' ? 'success' : instance.status === 'stale' ? 'warning' : 'muted'} />
      <span className="truncate">{clientLabel(instance.client, t)}</span>
      <span className="font-mono text-muted-foreground">{instance.version}</span>
      {isThisApp ? <span className="text-muted-foreground">· {t('runtime_this_app')}</span> : null}
    </span>
  );
}
