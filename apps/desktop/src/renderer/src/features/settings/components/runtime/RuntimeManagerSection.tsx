import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  FolderOpenIcon,
  LoaderIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCwIcon,
  ScrollTextIcon,
  ServerIcon,
  SquareIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import { IconButton } from '@/ui/icon-button';
import { Switch } from '@/ui/switch';
import { StatusBadge, StatusDot, type StatusTone } from '@/ui/status';
import { cn } from '@/lib/utils';
import { abbreviateHomePath } from '@/lib/display-path';
import { showInFileManagerKey } from '@/lib/file-manager';
import {
  getElectronAPI,
  type DebugInfo,
  type RuntimeHostControlAction,
  type RuntimeHostLifecycleStatus,
  type RuntimeManagerInstance,
} from '@/lib/rpc';
import {
  MetaList,
  SectionHeading,
  SettingsCard,
  SettingsCardHeader,
  SettingsInlineMessage,
  type SettingsActionMessage,
} from '@/features/settings/components/settings-primitives';
import { formatRelativeTime, formatUptime } from '@/features/settings/lib/runtime-format';
import { settle } from '@/lib/settle';

export const RUNTIME_MANAGER_QUERY_KEY = ['settings', 'runtime-manager'] as const;

export type OpenRuntimeLogs = (target: { instanceId: string | null }) => void;

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Settings → Runtime for the local machine: the background runtime and every instance on disk. */
export function RuntimeManagerSection({ onOpenLogs }: { onOpenLogs: OpenRuntimeLogs }) {
  const { t, i18n } = useTranslation('settings');
  const [message, setMessage] = useState<SettingsActionMessage | null>(null);
  const [pendingAction, setPendingAction] = useState<RuntimeHostControlAction | 'autostart' | null>(null);

  const hostQuery = useQuery({
    queryKey: [...RUNTIME_MANAGER_QUERY_KEY, 'host'],
    queryFn: () => getElectronAPI().getRuntimeHostOverview(),
    staleTime: 2_000,
    refetchInterval: 5_000,
  });
  const debugQuery = useQuery<DebugInfo>({
    queryKey: [...RUNTIME_MANAGER_QUERY_KEY, 'debug-info'],
    queryFn: () => getElectronAPI().getDebugInfo(),
    staleTime: 2_000,
    refetchInterval: 5_000,
  });
  const instancesQuery = useQuery({
    queryKey: RUNTIME_MANAGER_QUERY_KEY,
    queryFn: () => getElectronAPI().listRuntimeManagerInstances(),
    staleTime: 5_000,
    refetchInterval: 15_000,
  });

  const host = hostQuery.data;
  const lifecycle = host?.runtime.lifecycle;
  const runtimeUrl = host?.runtime.runtimeUrl ?? debugQuery.data?.runtime.runtimeUrl ?? null;
  const instances = useMemo(() => instancesQuery.data?.instances ?? [], [instancesQuery.data]);
  const connected = runtimeUrl ? instances.find((instance) => instance.runtimeUrl === runtimeUrl) ?? null : null;
  const runtimeError = lifecycle === 'error'
    ? debugQuery.data?.runtime.runtimeError ?? t('runtime_host_error_detail')
    : null;

  const refreshAll = useCallback(async () => {
    setMessage(null);
    await Promise.all([hostQuery.refetch(), debugQuery.refetch(), instancesQuery.refetch()]);
  }, [debugQuery, hostQuery, instancesQuery]);

  const control = useCallback(async (action: RuntimeHostControlAction) => {
    setPendingAction(action);
    setMessage(null);
    const settled = await settle(async () => {
      await getElectronAPI().controlRuntimeHost(action);
      await refreshAll();
      setMessage({ ok: true, message: t(`runtime_host_${action}_success`), at: Date.now() });
    });
    if (!settled.ok) {
      const error = settled.error;
      setMessage({ ok: false, message: errorText(error), at: Date.now() });
    }
    setPendingAction((current) => (current === action ? null : current));
  }, [refreshAll, t]);

  const setStartAtLogin = useCallback(async (enabled: boolean) => {
    setPendingAction('autostart');
    setMessage(null);
    const settled = await settle(async () => {
      await getElectronAPI().setRuntimeHostStartAtLogin(enabled);
      await hostQuery.refetch();
      setMessage({
        ok: true,
        message: enabled ? t('runtime_host_autostart_enabled') : t('runtime_host_autostart_disabled'),
        at: Date.now(),
      });
    });
    if (!settled.ok) {
      const error = settled.error;
      setMessage({ ok: false, message: errorText(error), at: Date.now() });
    }
    setPendingAction((current) => (current === 'autostart' ? null : current));
  }, [hostQuery, t]);

  const copyUrl = useCallback(async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setMessage({ ok: true, message: t('runtime_url_copied'), at: Date.now() });
    } catch {
      setMessage({ ok: false, message: t('runtime_url_copy_failed'), at: Date.now() });
    }
  }, [t]);

  const reveal = useCallback(async (path: string) => {
    const result = await getElectronAPI().showItemInFolder(path);
    if (!result.ok) setMessage({ ok: false, message: result.error ?? t('runtime_folder_open_failed'), at: Date.now() });
  }, [t]);

  const busy = pendingAction !== null;
  const transitioning = lifecycle === 'starting' || lifecycle === 'restarting';
  const canStart = Boolean(host) && (lifecycle === 'stopped' || lifecycle === 'error');
  const startAtLogin = Boolean(host?.startAtLoginDesired && host.autostart.enabled);
  const uptime = connected?.uptime ?? null;

  const showUptime = lifecycle === 'running' && uptime != null;
  const restartAttempts = host ? host.runtime.restartAttempt : 0;
  const hostDetails = [
    host?.runtime.version ? `v${host.runtime.version}` : null,
    showUptime ? t('runtime_up_for', { duration: formatUptime(uptime ?? 0) }) : null,
    host?.runtime.manuallyStopped ? t('runtime_stopped_by_you') : null,
    restartAttempts > 0 ? t('runtime_restart_attempts', { count: restartAttempts }) : null,
  ].filter(Boolean).join(' · ');
  const hostSummary = hostDetails || t('runtime_host_desc');

  return (
    <div className="flex flex-col gap-5">
      <SectionHeading
        parentGap={20}
        title={t('runtime_manager')}
        description={t('runtime_manager_desc')}
        actions={(
          <IconButton
            icon={RefreshCwIcon}
            label={t('refresh')}
            variant="outline"
            className={cn(instancesQuery.isFetching && '[&_svg]:animate-spin')}
            disabled={instancesQuery.isFetching}
            onClick={() => void refreshAll()}
          />
        )}
      />

      <SettingsCard>
        <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className={cn(
              'flex size-10 shrink-0 items-center justify-center rounded-lg border',
              lifecycleIconClass(lifecycle),
            )}>
              <ServerIcon className="size-5" aria-hidden />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold">{t('runtime_host')}</h3>
                <StatusBadge tone={lifecycleTone(lifecycle)} dot>
                  {lifecycleLabel(lifecycle, t)}
                </StatusBadge>
              </div>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                {hostSummary}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canStart ? (
              <Button size="sm" disabled={busy} onClick={() => void control('start')}>
                {pendingAction === 'start' ? <LoaderIcon size="1em" className="animate-spin" /> : <PlayIcon size="1em" />}
                {t('runtime_host_start')}
              </Button>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || lifecycle !== 'running'}
                  onClick={() => void control('restart')}
                >
                  {pendingAction === 'restart' || lifecycle === 'restarting'
                    ? <LoaderIcon size="1em" className="animate-spin" />
                    : <RotateCwIcon size="1em" />}
                  {t('runtime_host_restart')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !host || transitioning}
                  onClick={() => void control('stop')}
                >
                  {pendingAction === 'stop' ? <LoaderIcon size="1em" className="animate-spin" /> : <SquareIcon size="1em" />}
                  {t('runtime_host_stop')}
                </Button>
              </>
            )}
          </div>
        </div>

        {runtimeError ? (
          <div className="mx-4 mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            <span className="min-w-0 flex-1 wrap-break-word">{runtimeError}</span>
            <Button size="xs" variant="outline" onClick={() => onOpenLogs({ instanceId: connected?.id ?? null })}>
              <ScrollTextIcon size="1em" />
              {t('runtime_view_logs')}
            </Button>
          </div>
        ) : null}

        <div className="border-t border-border/50 px-4 py-3">
          <MetaList
            items={[
              {
                label: t('runtime_address'),
                mono: true,
                title: runtimeUrl ?? undefined,
                value: runtimeUrl ? (
                  <span className="inline-flex max-w-full items-center gap-1">
                    <span className="truncate">{runtimeUrl}</span>
                    <IconButton
                      icon={CopyIcon}
                      label={t('copy_url')}
                      size="icon-xs"
                      className="-my-1"
                      onClick={() => void copyUrl(runtimeUrl)}
                    />
                  </span>
                ) : t('not_available'),
              },
              { label: t('port'), mono: true, value: host?.runtime.port ?? t('not_available') },
              {
                label: t('desktop_connection'),
                value: debugQuery.data
                  ? `${connectionLabel(debugQuery.data, t)} · ${debugQuery.data.runtime.phase}`
                  : t('checking'),
              },
              { label: t('pid'), mono: true, value: host?.runtime.pid ?? t('not_available') },
            ]}
          />
        </div>

        <div className="flex items-center justify-between gap-4 border-t border-border/50 px-4 py-3">
          <div className="min-w-0">
            <div className="text-sm font-medium">{t('runtime_host_start_at_login')}</div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {host?.autostart.requiresApproval
                ? t('runtime_host_startup_approval')
                : host?.startAtLoginDesired && !host.autostart.enabled
                  ? t('runtime_host_startup_os_disabled')
                  : !host || host.autostart.supported
                    ? t('runtime_host_start_at_login_desc')
                    : t('runtime_host_startup_unsupported')}
            </p>
          </div>
          <Switch
            checked={startAtLogin}
            disabled={busy || !host?.autostart.supported}
            onCheckedChange={(checked) => void setStartAtLogin(checked)}
            aria-label={t('runtime_host_start_at_login')}
          />
        </div>
      </SettingsCard>

      <SettingsInlineMessage message={message} />

      <RuntimeInstancesCard
        instances={instances}
        loading={instancesQuery.isLoading}
        error={instancesQuery.error}
        connectedId={connected?.id ?? null}
        runtimeHome={instancesQuery.data?.runtimeHome ?? null}
        locale={i18n.language}
        onOpenLogs={onOpenLogs}
        onReveal={reveal}
      />
    </div>
  );
}

function RuntimeInstancesCard({
  instances,
  loading,
  error,
  connectedId,
  runtimeHome,
  locale,
  onOpenLogs,
  onReveal,
}: {
  instances: RuntimeManagerInstance[];
  loading: boolean;
  error: unknown;
  connectedId: string | null;
  runtimeHome: string | null;
  locale: string;
  onOpenLogs: OpenRuntimeLogs;
  onReveal: (path: string) => Promise<void>;
}) {
  const { t } = useTranslation('settings');
  const [showStopped, setShowStopped] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // Running and stale instances need attention; stopped ones are history.
  const active = instances.filter((instance) => instance.status !== 'stopped' || instance.id === connectedId);
  const stopped = instances
    .filter((instance) => instance.status === 'stopped' && instance.id !== connectedId)
    .sort((left, right) => right.version.localeCompare(left.version, undefined, { numeric: true }));
  const visible = showStopped ? [...active, ...stopped] : active;
  const running = instances.filter((instance) => instance.status === 'running').length;

  return (
    <SettingsCard>
      <SettingsCardHeader
        title={t('runtime_instances')}
        description={runtimeHome
          ? t('runtime_instances_desc', { path: abbreviateHomePath(runtimeHome) })
          : t('runtime_instances_desc_short')}
        actions={instances.length > 0 ? (
          <span className="text-xs text-muted-foreground">
            {t('runtime_instances_summary', { running, total: instances.length })}
          </span>
        ) : null}
      />
      {error && !loading ? (
        <div className="border-t border-border/50 px-4 py-3 text-xs text-destructive">{errorText(error)}</div>
      ) : loading ? (
        <div className="border-t border-border/50 px-4 py-4 text-xs text-muted-foreground">{t('checking')}</div>
      ) : instances.length === 0 ? (
        <div className="border-t border-border/50 px-4 py-4 text-xs text-muted-foreground">{t('runtime_no_instances')}</div>
      ) : (
        <ul className="divide-y divide-border/40 border-t border-border/50">
          {visible.map((instance) => (
            <RuntimeInstanceRow
              key={instance.id}
              instance={instance}
              isThisApp={instance.id === connectedId}
              expanded={expandedId === instance.id}
              locale={locale}
              onToggle={() => setExpandedId((current) => (current === instance.id ? null : instance.id))}
              onOpenLogs={() => onOpenLogs({ instanceId: instance.id })}
              onReveal={() => void onReveal(instance.dir)}
            />
          ))}
          {active.length === 0 && !showStopped ? (
            <li className="px-4 py-3 text-xs text-muted-foreground">{t('runtime_none_running')}</li>
          ) : null}
        </ul>
      )}
      {stopped.length > 0 ? (
        <button
          type="button"
          className="flex w-full items-center gap-1.5 border-t border-border/50 px-4 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
          aria-expanded={showStopped}
          onClick={() => setShowStopped((value) => !value)}
        >
          {showStopped ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
          {showStopped
            ? t('runtime_hide_stopped')
            : t('runtime_show_stopped', { count: stopped.length })}
        </button>
      ) : null}
    </SettingsCard>
  );
}

function RuntimeInstanceRow({
  instance,
  isThisApp,
  expanded,
  locale,
  onToggle,
  onOpenLogs,
  onReveal,
}: {
  instance: RuntimeManagerInstance;
  isThisApp: boolean;
  expanded: boolean;
  locale: string;
  onToggle: () => void;
  onOpenLogs: () => void;
  onReveal: () => void;
}) {
  const { t } = useTranslation('settings');
  const platform = getElectronAPI().platform;
  const tone = instanceTone(instance);
  const startedAt = instance.startedAt ? Date.parse(instance.startedAt) : NaN;
  const summary = instance.status === 'running'
    ? [
      instance.port != null ? t('runtime_port_value', { port: instance.port }) : null,
      instance.uptime != null ? t('runtime_up_for', { duration: formatUptime(instance.uptime) }) : null,
    ].filter(Boolean).join(' · ')
    : instance.status === 'stale'
      ? t('runtime_stale_hint')
      : t('runtime_stopped');

  return (
    <li>
      <div className="group flex min-w-0 items-center gap-3 px-4 py-2.5">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-3 text-left"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          {expanded
            ? <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
            : <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />}
          <StatusDot tone={tone} pulse={instance.status === 'running' && !instance.healthy} />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate text-sm font-medium">{clientLabel(instance.client, t)}</span>
              <span className="shrink-0 font-mono text-xs text-muted-foreground">{instance.version}</span>
              {isThisApp ? <StatusBadge tone="info">{t('runtime_this_app')}</StatusBadge> : null}
            </span>
            <span className={cn(
              'block truncate text-xs',
              instance.status === 'stale' ? 'text-warning' : 'text-muted-foreground',
            )}>
              {summary}
            </span>
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="xs" variant="ghost" onClick={onOpenLogs}>
            <ScrollTextIcon size="1em" />
            {t('runtime_logs')}
          </Button>
          <IconButton
            icon={FolderOpenIcon}
            label={t(showInFileManagerKey(platform))}
            onClick={onReveal}
          />
        </div>
      </div>
      {expanded ? (
        <div className="space-y-3 border-t border-border/30 bg-muted/20 px-4 py-3 pl-11">
          {instance.error ? (
            <p className="rounded-md border border-warning/25 bg-warning/5 px-2.5 py-1.5 text-xs text-warning">
              {instance.error}
            </p>
          ) : null}
          <MetaList
            items={[
              { label: t('runtime_status'), value: instanceStatusLabel(instance, t) },
              { label: t('scope'), value: instance.scope, mono: true },
              { label: t('pid'), value: instance.pid ?? t('not_available'), mono: true },
              { label: t('port'), value: instance.port ?? t('not_available'), mono: true },
              {
                label: t('runtime_started'),
                value: Number.isFinite(startedAt) ? formatRelativeTime(startedAt, locale) : t('not_available'),
                title: instance.startedAt ?? undefined,
              },
              { label: t('runtime_instance_id'), value: instance.id, mono: true, title: instance.id },
              { label: t('runtime_folder'), value: abbreviateHomePath(instance.dir), mono: true, title: instance.dir },
              { label: t('runtime_logs_folder'), value: abbreviateHomePath(instance.logsDir), mono: true, title: instance.logsDir },
            ]}
          />
          {instance.lazyDependencies.length > 0 ? (
            <div>
              <div className="mb-1.5 text-xs font-medium text-muted-foreground">{t('lazy_dependencies')}</div>
              <div className="flex flex-wrap gap-1.5">
                {instance.lazyDependencies.map((dependency) => (
                  <StatusBadge
                    key={dependency.group}
                    tone={lazyTone(dependency.status)}
                    title={dependency.lastError ?? dependency.path}
                  >
                    {dependency.group}: {dependency.status ?? t('unknown_status')}
                  </StatusBadge>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function connectionLabel(debugInfo: DebugInfo, t: Translate): string {
  return debugInfo.runtime.runtimeUrl ? t('runtime_connected') : t('runtime_not_connected');
}

export function clientLabel(client: string, t: Translate): string {
  if (client === 'desktop') return t('runtime_client_desktop');
  if (client === 'cli') return t('runtime_client_cli');
  if (client === 'vscode' || client === 'vscode-extension') return t('runtime_client_vscode');
  return client;
}

function lifecycleLabel(lifecycle: RuntimeHostLifecycleStatus | undefined, t: Translate): string {
  if (lifecycle === 'running') return t('runtime_host_running');
  if (lifecycle === 'starting') return t('runtime_host_starting');
  if (lifecycle === 'restarting') return t('runtime_host_restarting');
  if (lifecycle === 'stopped') return t('runtime_host_stopped');
  if (lifecycle === 'error') return t('runtime_host_error');
  return t('checking');
}

function lifecycleTone(lifecycle: RuntimeHostLifecycleStatus | undefined): StatusTone {
  if (lifecycle === 'running') return 'success';
  if (lifecycle === 'starting' || lifecycle === 'restarting') return 'warning';
  if (lifecycle === 'error') return 'danger';
  return 'muted';
}

function lifecycleIconClass(lifecycle: RuntimeHostLifecycleStatus | undefined): string {
  if (lifecycle === 'running') return 'border-success/30 bg-success/10 text-success';
  if (lifecycle === 'starting' || lifecycle === 'restarting') return 'border-warning/30 bg-warning/10 text-warning';
  if (lifecycle === 'error') return 'border-destructive/30 bg-destructive/10 text-destructive';
  return 'border-border/60 bg-muted text-muted-foreground';
}

function instanceTone(instance: RuntimeManagerInstance): StatusTone {
  if (instance.status === 'running') return instance.healthy ? 'success' : 'warning';
  if (instance.status === 'stale') return 'warning';
  return 'muted';
}

function instanceStatusLabel(instance: RuntimeManagerInstance, t: Translate): string {
  if (instance.status === 'running') return t('runtime_running');
  if (instance.status === 'stale') return t('runtime_stale');
  return t('runtime_stopped');
}

function lazyTone(status: string | null): StatusTone {
  if (status === 'ready') return 'success';
  if (status === 'failed') return 'danger';
  if (status === 'installing' || status === 'retrying') return 'warning';
  return 'muted';
}
