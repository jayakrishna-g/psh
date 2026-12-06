import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { HardDriveIcon, LoaderIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import { cn } from '@/lib/utils';
import { formatBytes } from '@/lib/format-bytes';
import { abbreviateHomePath } from '@/lib/display-path';
import type { StorageUsageReport } from 'cairnly-runtime-bindings/storage';
import { SettingsCard, SettingsCardHeader } from '@/features/settings/components/settings-primitives';
import { formatCount, formatRelativeTime, formatShare } from '@/features/settings/lib/runtime-format';
import type { DeviceBreakdown, DeviceSegmentId } from '@/features/settings/lib/storage-breakdown';

/** Theme-aware series colors (the theme engine derives `--chart-*` from the accent). */
const SEGMENT_COLOR: Record<DeviceSegmentId, string> = {
  chats: 'bg-[var(--chart-1)]',
  'archived-chats': 'bg-[var(--chart-3)]',
  'removed-chats': 'bg-[var(--chart-4)]',
  worktrees: 'bg-[var(--chart-2)]',
  runtime: 'bg-[var(--chart-5)]',
  logs: 'bg-info',
  other: 'bg-muted-foreground/40',
};

const SEGMENT_LABEL: Record<DeviceSegmentId, string> = {
  chats: 'storage_segment_chats',
  'archived-chats': 'storage_segment_archived_chats',
  'removed-chats': 'storage_segment_removed_chats',
  worktrees: 'storage_segment_worktrees',
  runtime: 'storage_segment_runtime',
  logs: 'storage_segment_logs',
  other: 'storage_segment_other',
};

/** "This device": everything Cairnly keeps on this computer, by what it is. */
export function DeviceSummary({ report, breakdown, title, worktreesRoot, updating, worktreesPending, locale }: {
  report: StorageUsageReport;
  breakdown: DeviceBreakdown;
  /** An SSH Space's name; this computer is "This device". */
  title?: string;
  worktreesRoot: string | null;
  /** Chat records or worktree sizes still on their way. */
  updating: boolean;
  worktreesPending: boolean;
  locale: string;
}) {
  const { t } = useTranslation('settings');
  return (
    <SettingsCard>
      <SettingsCardHeader
        title={title ?? t('storage_device_title')}
        description={title ? t('storage_host_desc', { name: title }) : t('storage_device_desc')}
        actions={updating ? (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <LoaderIcon className="size-3.5 animate-spin" aria-hidden />
            {t('storage_updating')}
          </span>
        ) : null}
      />
      <div className="space-y-3 px-4 pb-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <div className="text-sm font-semibold tabular-nums">
            {t('storage_device_used', { size: formatBytes(breakdown.totalBytes) })}
          </div>
          {report.disk ? (
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <HardDriveIcon className="size-3.5" aria-hidden />
              {t('storage_disk_free', {
                free: formatBytes(report.disk.freeBytes),
                total: formatBytes(report.disk.totalBytes),
              })}
              {' · '}
              {t('storage_disk_share', { share: formatShare(breakdown.totalBytes, report.disk.totalBytes) })}
            </div>
          ) : null}
        </div>

        <div className="flex h-3 w-full overflow-hidden rounded-full bg-muted" role="img" aria-label={t('storage_breakdown')}>
          {breakdown.segments.filter((segment) => segment.bytes > 0).map((segment) => (
            <div
              key={segment.id}
              className={cn('h-full min-w-0.5 border-r border-card last:border-r-0', SEGMENT_COLOR[segment.id])}
              style={{ flexGrow: segment.bytes, flexBasis: 0 }}
              title={`${t(SEGMENT_LABEL[segment.id])} · ${formatBytes(segment.bytes)}`}
            />
          ))}
        </div>

        <ul className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
          {breakdown.segments.map((segment) => (
            <li key={segment.id} className="min-w-0">
              <div className="flex min-w-0 items-center gap-2 text-xs">
                <span className={cn('size-2.5 shrink-0 rounded-full', SEGMENT_COLOR[segment.id])} aria-hidden />
                <span className="truncate">{t(SEGMENT_LABEL[segment.id])}</span>
              </div>
              <div className="mt-0.5 text-sm tabular-nums text-muted-foreground">
                {formatBytes(segment.bytes)}
                {segment.id === 'worktrees' && worktreesPending ? ` · ${t('storage_updating')}` : null}
              </div>
            </li>
          ))}
        </ul>

        <div className="space-y-0.5 text-xs text-muted-foreground">
          <div className="truncate font-mono" title={[report.root, worktreesRoot].filter(Boolean).join(' · ')}>
            {[report.root, worktreesRoot].filter((path): path is string => Boolean(path)).map(abbreviateHomePath).join(' · ')}
          </div>
          <div>
            {t('storage_scan_summary', {
              files: formatCount(report.fileCount, locale),
              when: formatRelativeTime(report.scannedAt, locale),
              seconds: (report.durationMs / 1000).toFixed(1),
            })}
          </div>
        </div>
      </div>
    </SettingsCard>
  );
}

/** Ways to make room: chats and worktrees here, archived chats in the Recycle bin. */
export function StorageActions({ onReviewChats, onManageWorktrees, onOpenRecycleBin }: {
  onReviewChats: () => void;
  onManageWorktrees: () => void;
  onOpenRecycleBin?: () => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <>
      <SettingsCard>
        <ActionRow
          title={t('storage_cleanup_title')}
          description={t('storage_cleanup_desc')}
          action={<Button size="sm" variant="outline" onClick={onReviewChats}>{t('storage_cleanup_review')}</Button>}
        />
      </SettingsCard>
      <SettingsCard className="divide-y divide-border/50">
        <ActionRow
          title={t('storage_worktrees_title')}
          description={t('storage_worktrees_desc')}
          action={<Button size="sm" variant="outline" onClick={onManageWorktrees}>{t('storage_manage')}</Button>}
        />
        {onOpenRecycleBin ? (
          <ActionRow
            title={t('storage_archived_title')}
            description={t('storage_archived_desc')}
            action={<Button size="sm" variant="outline" onClick={onOpenRecycleBin}>{t('storage_manage')}</Button>}
          />
        ) : null}
      </SettingsCard>
    </>
  );
}

function ActionRow({ title, description, action }: { title: string; description: string; action: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3.5">
      <div className="min-w-0">
        <div className="text-sm font-medium">{title}</div>
        <div className="mt-0.5 text-xs text-muted-foreground">{description}</div>
      </div>
      <div className="shrink-0">{action}</div>
    </div>
  );
}
