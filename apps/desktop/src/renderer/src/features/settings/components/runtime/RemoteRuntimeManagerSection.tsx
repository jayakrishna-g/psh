import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { FolderOpenIcon, ServerIcon } from 'lucide-react';
import { StatusBadge, type StatusTone } from '@/ui/status';
import { queryKeys } from '@/lib/query-keys';
import { getElectronAPI, type RemoteWorkspaceWithStatus } from '@/lib/rpc';
import type { SpaceSummary } from '@shared/space-types';
import {
  MetaList,
  SectionHeading,
  SettingsCard,
  SettingsCardHeader,
} from '@/features/settings/components/settings-primitives';

/** Settings → Runtime while an SSH Space is active: that host's runtime and projects. */
export function RemoteRuntimeManagerSection({ space }: { space: SpaceSummary }) {
  const { t } = useTranslation('settings');
  const connection = space.connection;
  const address = connection ? `${connection.user}@${connection.host}:${connection.port}` : null;
  const { data: allRemoteWorkspaces = [] } = useQuery<RemoteWorkspaceWithStatus[]>({
    queryKey: queryKeys.remoteWorkspaces(),
    queryFn: () => getElectronAPI().listRemoteWorkspaces(),
  });
  const workspaces = allRemoteWorkspaces.filter((workspace) => space.workspaceIds.includes(workspace.id));

  return (
    <div className="flex flex-col gap-5">
      <SectionHeading title={t('runtime_manager')} description={t('runtime_remote_manager_desc')} parentGap={20} />

      <SettingsCard>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted text-muted-foreground">
              <ServerIcon className="size-5" aria-hidden />
            </div>
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold">{space.name}</div>
              <div className="truncate font-mono text-xs text-muted-foreground">{address ?? ''}</div>
            </div>
          </div>
          <StatusBadge tone={remoteSpaceStatusTone(space)} dot>
            {remoteSpaceStatusLabel(space, t)}
          </StatusBadge>
        </div>
        <div className="border-t border-border/50 px-4 py-3">
          <MetaList
            items={[
              { label: t('runtime_host_address'), value: address ?? '—', mono: true, title: address ?? undefined },
              {
                label: t('connected_runtime'),
                value: space.runtimeUrl ?? t('runtime_not_connected'),
                mono: true,
                title: space.runtimeUrl ?? undefined,
              },
            ]}
          />
        </div>
        {space.error ? (
          <div className="mx-4 mb-4 rounded-md border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            {space.error}
          </div>
        ) : null}
      </SettingsCard>

      <SettingsCard>
        <SettingsCardHeader title={t('runtime_remote_workspaces')} />
        {workspaces.length > 0 ? (
          <ul className="divide-y divide-border/40 border-t border-border/50">
            {workspaces.map((workspace) => (
              <li key={workspace.id} className="flex min-w-0 items-center gap-3 px-4 py-2.5">
                <FolderOpenIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm">{workspace.label}</div>
                  <div className="truncate font-mono text-xs text-muted-foreground">{workspace.remoteRoot}</div>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <div className="border-t border-border/50 px-4 py-4 text-xs text-muted-foreground">
            {t('runtime_no_remote_workspaces')}
          </div>
        )}
      </SettingsCard>
    </div>
  );
}

function remoteSpaceStatusTone(space: SpaceSummary): StatusTone {
  if (space.connected) return 'success';
  if (space.status === 'connecting') return 'warning';
  if (space.status === 'unreachable' || space.status === 'runtime_failed') return 'danger';
  return 'muted';
}

function remoteSpaceStatusLabel(space: SpaceSummary, t: (key: string) => string): string {
  if (space.connected) return t('runtime_connected');
  if (space.status === 'connecting') return t('runtime_target_connecting');
  if (space.status === 'runtime_failed') return t('runtime_failed');
  if (space.status === 'unreachable') return t('unavailable');
  return t('runtime_not_connected');
}
