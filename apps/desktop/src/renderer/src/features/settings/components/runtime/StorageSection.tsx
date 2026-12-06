import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronRightIcon,
  FileIcon,
  FolderIcon,
  FolderOpenIcon,
  LinkIcon,
  LoaderIcon,
  RefreshCwIcon,
  Trash2Icon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import { IconButton } from '@/ui/icon-button';
import { StatusBadge, type StatusTone } from '@/ui/status';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { cn } from '@/lib/utils';
import { formatBytes } from '@/lib/format-bytes';
import { abbreviateHomePath } from '@/lib/display-path';
import { showInFileManagerKey } from '@/lib/file-manager';
import {
  RuntimeStorageClient,
  type StorageAnnotation,
  type StorageCategoryId,
  type StorageNode,
  type StorageRemovalProgress,
  type StorageRemovalResult,
  type StorageUsageReport,
} from 'cairnly-runtime-bindings/storage';
import { getElectronAPI } from '@/lib/rpc';
import { useActiveSpace } from '@/providers/space-provider';
import {
  SectionHeading,
  SettingsCard,
  SettingsCardHeader,
  SettingsInlineMessage,
  type SettingsActionMessage,
} from '@/features/settings/components/settings-primitives';
import { formatCount, formatRelativeTime } from '@/features/settings/lib/runtime-format';
import {
  categoryForPath,
  findStorageNode,
  knownEntryKey,
  summarizeUnused,
  type UnusedSummary,
} from '@/features/settings/lib/storage-view';
import { chatCleanupRows, chatStorage as chatStorageFor, deviceBreakdown } from '@/features/settings/lib/storage-breakdown';
import { useSpaceProjects } from '@/features/settings/lib/use-chat-storage';
import { queryKeys } from '@/lib/query-keys';
import { RUNTIME_MANAGER_QUERY_KEY } from '@/features/settings/components/runtime/RuntimeManagerSection';
import { DeviceSummary, StorageActions } from '@/features/settings/components/runtime/DeviceStorage';
import { ChatCleanupDialog, type ChatCleanupResult } from '@/features/settings/components/runtime/ChatCleanupDialog';
import { WorktreesDialog, type WorktreeRemoval } from '@/features/settings/components/runtime/WorktreesDialog';
import { settle } from '@/lib/settle';

const STORAGE_QUERY_KEY = ['settings', 'storage'] as const;

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Theme-aware series colors (the theme engine derives `--chart-*` from the accent). */
const CATEGORY_COLOR: Record<StorageCategoryId, string> = {
  runtime: 'bg-[var(--chart-1)]',
  toolchain: 'bg-[var(--chart-2)]',
  projects: 'bg-[var(--chart-3)]',
  databases: 'bg-[var(--chart-4)]',
  logs: 'bg-[var(--chart-5)]',
  caches: 'bg-info',
  settings: 'bg-muted-foreground/60',
  other: 'bg-muted-foreground/30',
};

/**
 * Settings → Storage: what Cairnly keeps on the active Space's computer (chats,
 * worktrees, the runtime) and what of it is still used, with ways to clean it
 * up. The Space's runtime measures and removes, so an SSH host works the same.
 */
export function StorageSection({ onOpenRecycleBin }: { onOpenRecycleBin?: () => void }) {
  const { t, i18n } = useTranslation('settings');
  const queryClient = useQueryClient();
  const [trail, setTrail] = useState<string[]>([]);
  const [rescanning, setRescanning] = useState(false);
  const [message, setMessage] = useState<SettingsActionMessage | null>(null);
  const [reclaiming, setReclaiming] = useState(false);
  // Paths finished so far: deleting old builds can take minutes (Windows).
  const [progress, setProgress] = useState<StorageRemovalProgress | null>(null);
  const { confirm, confirmDialog } = useConfirmDialog();
  const { activeSpace, runtimeUrl } = useActiveSpace();
  // Only this computer's folders open in its file manager.
  const local = activeSpace.kind === 'local';
  const platform = getElectronAPI().platform;
  const client = useMemo(() => (runtimeUrl ? new RuntimeStorageClient(runtimeUrl) : null), [runtimeUrl]);
  const reportKey = useMemo(() => [...STORAGE_QUERY_KEY, runtimeUrl] as const, [runtimeUrl]);
  const worktreesKey = useMemo(() => [...reportKey, 'worktrees'] as const, [reportKey]);

  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [worktreesOpen, setWorktreesOpen] = useState(false);

  const reportQuery = useQuery({
    queryKey: reportKey,
    queryFn: () => client!.report(false),
    enabled: client !== null,
    staleTime: 60_000,
  });
  const report = reportQuery.data;
  const worktreesQuery = useQuery({
    queryKey: worktreesKey,
    queryFn: () => client!.worktrees(false),
    enabled: client !== null,
    staleTime: 60_000,
  });
  const spaceProjects = useSpaceProjects();
  const chatStorage = useMemo(() => chatStorageFor(report, spaceProjects), [report, spaceProjects]);
  const breakdown = useMemo(
    () => (report ? deviceBreakdown(report, worktreesQuery.data?.worktrees ?? null, chatStorage.facts) : null),
    [chatStorage.facts, report, worktreesQuery.data],
  );
  const cleanupRows = useMemo(
    () => (report && chatStorage.facts
      ? chatCleanupRows(report.chats, chatStorage.records, chatStorage.facts, chatStorage.labels)
      : []),
    [chatStorage, report],
  );
  const projects = spaceProjects.listed ?? [];

  /** Measure again after chats or worktrees went, and drop what the page knew about them. */
  const refreshAfterCleanup = useCallback(async () => {
    if (!client) return;
    const [next, worktrees] = await Promise.all([client.report(true), client.worktrees(true)]);
    queryClient.setQueryData(reportKey, next);
    queryClient.setQueryData(worktreesKey, worktrees);
    queryClient.removeQueries({ queryKey: [...reportKey, 'path'] });
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChatsAll() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.recycleBin() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() }),
    ]);
  }, [client, queryClient, reportKey, worktreesKey]);

  const chatsCleaned = useCallback(async (result: ChatCleanupResult) => {
    setCleanupOpen(false);
    const parts = [
      result.deleted > 0 ? t('storage_cleanup_done', { count: result.deleted, size: formatBytes(result.freedBytes) }) : null,
      result.failed.length > 0
        ? t('storage_cleanup_failed', { count: result.failed.length, detail: `${result.failed[0].title}: ${result.failed[0].detail}` })
        : null,
    ].filter(Boolean);
    setMessage({ ok: result.failed.length === 0, message: parts.join(' ') || t('storage_removed_nothing'), at: Date.now() });
    try {
      await refreshAfterCleanup();
    } catch (error) {
      setMessage({ ok: false, message: errorText(error), at: Date.now() });
    }
  }, [refreshAfterCleanup, setCleanupOpen, t]);

  const worktreeRemoved = useCallback(async (removal: WorktreeRemoval) => {
    const removed = t('storage_worktree_removed', { name: removal.name, size: formatBytes(removal.bytes) });
    setMessage(removal.projectFailure
      ? {
        ok: false,
        message: `${removed} ${t('storage_worktree_project_failed', { name: removal.projectFailure.name, detail: removal.projectFailure.detail })}`,
        at: Date.now(),
      }
      : { ok: true, message: removed, at: Date.now() });
    try {
      await refreshAfterCleanup();
    } catch (error) {
      setMessage({ ok: false, message: errorText(error), at: Date.now() });
    }
  }, [refreshAfterCleanup, t]);

  // A project in a removed worktree points at nothing: it leaves the app (a
  // local one's chats go to the Recycle bin).
  const removeProject = useCallback(async (projectId: string) => {
    if (local) {
      const result = await getElectronAPI().deleteLocalWorkspace(projectId);
      if (result.status !== 'removed') throw new Error(t('storage_worktree_project_busy'));
      return;
    }
    await getElectronAPI().removeRemoteWorkspace(projectId);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() }),
    ]);
  }, [local, queryClient, t]);

  const rescan = useCallback(async () => {
    setRescanning(true);
    setMessage(null);
    const settled = await settle(async () => {
      if (!client) return;
      const [next, worktrees] = await Promise.all([client.report(true), client.worktrees(true)]);
      queryClient.setQueryData(reportKey, next);
      queryClient.setQueryData(worktreesKey, worktrees);
      queryClient.removeQueries({ queryKey: [...reportKey, 'path'] });
    });
    if (!settled.ok) {
      const error = settled.error;
      setMessage({ ok: false, message: errorText(error), at: Date.now() });
    }
    setRescanning(false);
  }, [client, queryClient, reportKey, worktreesKey]);

  // One action removes everything Cairnly no longer uses; the runtime checks each
  // path again and keeps what a runtime is using or wrote in the last 15 minutes.
  const reclaim = useCallback(async (summaries: UnusedSummary[]) => {
    if (reclaiming || summaries.length === 0 || !client) return;
    const bytes = summaries.reduce((sum, summary) => sum + summary.bytes, 0);
    const confirmed = await confirm({
      title: t('storage_reclaim_title', { size: formatBytes(bytes) }),
      description: reclaimDescription(summaries, t),
      confirmLabel: t('storage_reclaim_confirm'),
      variant: 'destructive',
    });
    if (!confirmed) return;
    setReclaiming(true);
    setMessage(null);
    const settled = await settle(async () => {
      const result = await client.remove(summaries.flatMap((summary) => summary.paths), setProgress);
      setMessage(removalMessage(result, t));
      // Measure again, and drop what the page knew about the removed folders.
      const next = await client.report(true);
      queryClient.setQueryData(reportKey, next);
      queryClient.removeQueries({ queryKey: [...reportKey, 'path'] });
      void queryClient.invalidateQueries({ queryKey: RUNTIME_MANAGER_QUERY_KEY });
      setTrail((current) => {
        const gone = current.findIndex((path) => result.removed.some((item) => item.path === path));
        return gone === -1 ? current : current.slice(0, gone);
      });
    });
    if (!settled.ok) {
      const error = settled.error;
      setMessage({ ok: false, message: errorText(error), at: Date.now() });
    }
    setProgress(null);
    setReclaiming(false);
  }, [client, confirm, queryClient, reclaiming, reportKey, t]);

  const reveal = useCallback(async (path: string) => {
    const result = await getElectronAPI().showItemInFolder(path);
    if (!result.ok) setMessage({ ok: false, message: result.error ?? t('runtime_folder_open_failed'), at: Date.now() });
  }, [t]);


  return (
    <div className="flex flex-col gap-5">
      <SectionHeading
        parentGap={20}
        title={t('storage_title')}
        description={report
          ? t('storage_desc', { path: abbreviateHomePath(report.root) })
          : t('storage_desc_short')}
        actions={(
          <>
            {report && local ? (
              <Button size="sm" variant="outline" onClick={() => void reveal(report.root)}>
                <FolderOpenIcon size="1em" />
                {t(showInFileManagerKey(platform))}
              </Button>
            ) : null}
            <Button size="sm" variant="outline" disabled={rescanning || reportQuery.isLoading} onClick={() => void rescan()}>
              <RefreshCwIcon size="1em" className={cn((rescanning || reportQuery.isLoading) && 'animate-spin')} />
              {t('storage_rescan')}
            </Button>
          </>
        )}
      />

      <SettingsInlineMessage message={message} />

      {reportQuery.isLoading ? (
        <SettingsCard className="flex items-center gap-3 px-4 py-6 text-sm text-muted-foreground">
          <LoaderIcon className="size-4 animate-spin" aria-hidden />
          {t('storage_scanning')}
        </SettingsCard>
      ) : reportQuery.error || !report ? (
        <SettingsCard className="px-4 py-4 text-xs text-destructive">
          {errorText(reportQuery.error ?? t('storage_scan_failed'))}
        </SettingsCard>
      ) : (
        <>
          <DeviceSummary
            report={report}
            breakdown={breakdown!}
            worktreesRoot={worktreesQuery.data?.root || null}
            title={local ? undefined : activeSpace.name}
            updating={!chatStorage.facts || worktreesQuery.isLoading}
            worktreesPending={worktreesQuery.isLoading}
            locale={i18n.language}
          />
          <StorageActions
            onReviewChats={() => setCleanupOpen(true)}
            onManageWorktrees={() => setWorktreesOpen(true)}
            onOpenRecycleBin={local ? onOpenRecycleBin : undefined}
          />
          <ReclaimableSpace
            report={report}
            reclaiming={reclaiming}
            progress={progress}
            onReclaim={(summaries) => void reclaim(summaries)}
          />
          <StorageBrowser
            report={report}
            trail={trail}
            locale={i18n.language}
            client={client}
            reportKey={reportKey}
            onTrailChange={setTrail}
            onOpen={(path) => setTrail((current) => [...current, path])}
            onReveal={local ? (path) => void reveal(path) : undefined}
          />
          {report.otherLocations.length > 0 ? (
            <OtherLocations report={report} onReveal={local ? (path) => void reveal(path) : undefined} />
          ) : null}
        </>
      )}
      {confirmDialog}
      <ChatCleanupDialog
        open={cleanupOpen}
        onOpenChange={setCleanupOpen}
        rows={cleanupRows}
        runtimeUrl={runtimeUrl}
        onDone={(result) => void chatsCleaned(result)}
      />
      <WorktreesDialog
        open={worktreesOpen}
        onOpenChange={setWorktreesOpen}
        root={worktreesQuery.data?.root || null}
        worktrees={worktreesQuery.data?.worktrees ?? []}
        loading={worktreesQuery.isLoading}
        projects={projects}
        runtimeUrl={runtimeUrl}
        local={local}
        removeProject={removeProject}
        onRemoved={(removal) => void worktreeRemoved(removal)}
      />
    </div>
  );
}

function ReclaimableSpace({ report, reclaiming, progress, onReclaim }: {
  report: StorageUsageReport;
  reclaiming: boolean;
  progress: StorageRemovalProgress | null;
  onReclaim: (summaries: UnusedSummary[]) => void;
}) {
  const { t } = useTranslation('settings');
  const summaries = summarizeUnused(report).filter((summary) => summary.bytes > 0);
  const total = summaries.reduce((sum, summary) => sum + summary.bytes, 0);
  return (
    <SettingsCard>
      <SettingsCardHeader
        title={t('storage_reclaimable_title')}
        description={summaries.length > 0 ? t('storage_reclaimable_desc') : t('storage_reclaimable_none')}
        actions={summaries.length > 0 ? (
          <Button
            size="sm"
            variant="outline"
            className="text-destructive hover:text-destructive"
            disabled={reclaiming}
            onClick={() => onReclaim(summaries)}
          >
            {reclaiming ? <LoaderIcon size="1em" className="animate-spin" /> : <Trash2Icon size="1em" />}
            {!reclaiming
              ? t('storage_reclaim', { size: formatBytes(total) })
              : progress && progress.total > 1
                ? t('storage_removing_progress', { done: progress.done, total: progress.total })
                : t('storage_removing')}
          </Button>
        ) : null}
      />
      {summaries.length > 0 ? (
        <ul className="space-y-1 border-t border-border/50 px-4 py-3">
          {summaries.map((summary) => (
            <li key={summary.reason} className="text-xs text-muted-foreground">
              {unusedText(summary, report, t)}
            </li>
          ))}
        </ul>
      ) : null}
    </SettingsCard>
  );
}

function unusedText(summary: UnusedSummary, report: StorageUsageReport, t: Translate): string {
  const size = formatBytes(summary.bytes);
  if (summary.reason === 'old-runtime') {
    return t('storage_unused_old_runtime', {
      count: summary.count,
      size,
      version: report.currentRuntimeVersion ?? '—',
    });
  }
  if (summary.reason === 'inactive-logs') return t('storage_unused_inactive_logs', { count: summary.count, size });
  if (summary.reason === 'legacy-home') return t('storage_unused_legacy_home', { size });
  return t('storage_unused_rotated_logs', { count: summary.count, size });
}

function StorageBrowser({
  report,
  trail,
  locale,
  client,
  reportKey,
  onTrailChange,
  onOpen,
  onReveal,
}: {
  report: StorageUsageReport;
  trail: string[];
  locale: string;
  client: RuntimeStorageClient | null;
  reportKey: readonly unknown[];
  onTrailChange: (trail: string[]) => void;
  onOpen: (path: string) => void;
  /** Absent for a folder on another computer, which this one's file manager can't show. */
  onReveal?: (path: string) => void;
}) {
  const { t } = useTranslation('settings');
  const queryClient = useQueryClient();
  const platform = getElectronAPI().platform;
  const currentPath = trail[trail.length - 1] ?? report.root;
  const scanKey = (path: string) => [...reportKey, 'path', path, report.scannedAt];
  // The report keeps a few levels; a folder below them is scanned when opened,
  // and that scan also covers the folders inside it.
  const known = [report.root, ...trail].reverse().reduce<StorageNode | null>((found, ancestor) => {
    if (found?.children) return found;
    const tree = ancestor === report.root ? report.tree : queryClient.getQueryData<StorageNode>(scanKey(ancestor));
    return (tree && findStorageNode(tree, currentPath)) ?? found;
  }, null);
  const needsScan = !known?.children && (known?.kind ?? 'directory') === 'directory';
  const scanQuery = useQuery({
    queryKey: scanKey(currentPath),
    queryFn: () => client!.scanPath(currentPath),
    enabled: needsScan && client !== null,
    staleTime: Infinity,
  });
  const current = needsScan ? scanQuery.data ?? known : known;
  const children = current?.children ?? [];
  const largest = children[0]?.bytes ?? 0;

  const crumbs = useMemo(() => [report.root, ...trail], [report.root, trail]);

  return (
    <SettingsCard>
      <SettingsCardHeader
        title={t('storage_browse')}
        description={t('storage_browse_desc')}
      />
      <nav
        aria-label={t('storage_location')}
        className="flex min-w-0 flex-wrap items-center gap-0.5 border-y border-border/50 bg-muted/20 px-3 py-1.5 text-xs"
      >
        {crumbs.map((path, index) => {
          const last = index === crumbs.length - 1;
          const label = index === 0 ? abbreviateHomePath(path) : crumbName(report, path, t);
          return (
            <span key={path} className="flex min-w-0 items-center gap-0.5">
              {index > 0 ? <ChevronRightIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden /> : null}
              {last ? (
                <span className="truncate px-1 py-0.5 font-medium" aria-current="location">{label}</span>
              ) : (
                <button
                  type="button"
                  className="truncate rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
                  onClick={() => onTrailChange(trail.slice(0, index))}
                >
                  {label}
                </button>
              )}
            </span>
          );
        })}
        {current ? (
          <span className="ml-auto shrink-0 pl-2 tabular-nums text-muted-foreground">{formatBytes(current.bytes)}</span>
        ) : null}
      </nav>

      {needsScan && scanQuery.isLoading ? (
        <div className="flex items-center gap-2 px-4 py-4 text-xs text-muted-foreground">
          <LoaderIcon className="size-3.5 animate-spin" aria-hidden />
          {t('storage_scanning_folder')}
        </div>
      ) : needsScan && scanQuery.error ? (
        <div className="px-4 py-4 text-xs text-destructive">{errorText(scanQuery.error)}</div>
      ) : children.length === 0 ? (
        <div className="px-4 py-4 text-xs text-muted-foreground">{t('storage_folder_empty')}</div>
      ) : (
        <ul className="divide-y divide-border/40">
          {children.map((node) => (
            <StorageRow
              key={node.path}
              node={node}
              report={report}
              largest={largest}
              locale={locale}
              revealLabel={t(showInFileManagerKey(platform))}
              onOpen={() => onOpen(node.path)}
              onReveal={onReveal ? () => onReveal(node.path) : undefined}
            />
          ))}
          {current?.hiddenChildren ? (
            <li className="px-4 py-2 text-xs text-muted-foreground">
              {t('storage_more_items', {
                count: current.hiddenChildren.count,
                size: formatBytes(current.hiddenChildren.bytes),
              })}
            </li>
          ) : null}
        </ul>
      )}
    </SettingsCard>
  );
}

function StorageRow({
  node,
  report,
  largest,
  locale,
  revealLabel,
  onOpen,
  onReveal,
}: {
  node: StorageNode;
  report: StorageUsageReport;
  largest: number;
  locale: string;
  revealLabel: string;
  onOpen: () => void;
  onReveal?: () => void;
}) {
  const { t } = useTranslation('settings');
  const known = knownEntryKey(report.root, node.path);
  const label = known ? t(known) : node.name;
  const category = categoryForPath(report, node.path);
  const annotation = report.annotations[node.path];
  const isFolder = node.kind === 'directory';
  const Icon = isFolder ? FolderIcon : node.kind === 'symlink' ? LinkIcon : FileIcon;
  const meta = [
    isFolder ? t('storage_files', { count: node.fileCount, formatted: formatCount(node.fileCount, locale) }) : null,
    node.modifiedAt ? t('storage_modified', { when: formatRelativeTime(node.modifiedAt, locale) }) : null,
  ].filter(Boolean).join(' · ');

  const name = (
    <span className="flex min-w-0 items-center gap-2.5">
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm">{label}</span>
          {label !== node.name && label.toLowerCase() !== node.name.toLowerCase() ? (
            <span className="hidden min-w-0 truncate font-mono text-xs text-muted-foreground sm:inline">{node.name}</span>
          ) : null}
          {annotation ? <AnnotationBadge annotation={annotation} /> : null}
        </span>
        <span className="block truncate text-xs text-muted-foreground">
          {known ? `${t(`${known}_desc`)}${meta ? ` · ${meta}` : ''}` : meta}
        </span>
      </span>
    </span>
  );

  return (
    <li className="group flex min-w-0 items-center gap-3 px-4 py-2 transition-colors hover:bg-hover/60">
      {isFolder && node.fileCount > 0 ? (
        <button type="button" className="min-w-0 flex-1 text-left" onClick={onOpen} title={node.path}>
          {name}
        </button>
      ) : (
        <div className="min-w-0 flex-1" title={node.path}>{name}</div>
      )}
      <div className="hidden w-32 shrink-0 sm:block" aria-hidden>
        <div className="h-1.5 overflow-hidden rounded-full bg-muted">
          <div
            className={cn('h-full rounded-full', category ? CATEGORY_COLOR[category] : 'bg-muted-foreground/40')}
            style={{ width: `${largest > 0 ? Math.max(1, (node.bytes / largest) * 100) : 0}%` }}
          />
        </div>
      </div>
      <span className="w-16 shrink-0 text-right text-sm font-medium tabular-nums">{formatBytes(node.bytes)}</span>
      <div className="flex shrink-0 items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
        {onReveal ? <IconButton icon={FolderOpenIcon} label={revealLabel} onClick={onReveal} /> : null}
      </div>
      {isFolder && node.fileCount > 0 ? (
        <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      ) : (
        <span className="size-4 shrink-0" aria-hidden />
      )}
    </li>
  );
}

function AnnotationBadge({ annotation }: { annotation: StorageAnnotation }) {
  const { t } = useTranslation('settings');
  const tone: StatusTone = annotation.usage === 'in-use' ? 'success' : 'muted';
  const label = t(`storage_reason_${annotation.reason.replace(/-/g, '_')}`);
  return (
    <StatusBadge tone={tone} dot={annotation.usage === 'in-use'} title={annotation.label}>
      {annotation.label && annotation.reason !== 'current-runtime' ? `${label} · ${annotation.label}` : label}
    </StatusBadge>
  );
}

function OtherLocations({ report, onReveal }: {
  report: StorageUsageReport;
  onReveal?: (path: string) => void;
}) {
  const { t } = useTranslation('settings');
  const revealLabel = t(showInFileManagerKey(getElectronAPI().platform));
  return (
    <SettingsCard>
      <SettingsCardHeader title={t('storage_other_locations')} description={t('storage_other_locations_desc')} />
      <ul className="divide-y divide-border/40 border-t border-border/50">
        {report.otherLocations.map((location) => (
          <li key={location.path} className="flex min-w-0 items-center gap-3 px-4 py-2">
            <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span className="truncate font-mono text-xs" title={location.path}>{abbreviateHomePath(location.path)}</span>
              {report.annotations[location.path] ? <AnnotationBadge annotation={report.annotations[location.path]} /> : null}
            </span>
            <span className="w-16 shrink-0 text-right text-sm font-medium tabular-nums">{formatBytes(location.bytes)}</span>
            {onReveal ? <IconButton icon={FolderOpenIcon} label={revealLabel} onClick={() => onReveal(location.path)} /> : null}
          </li>
        ))}
      </ul>
    </SettingsCard>
  );
}

/**
 * The confirmation names what removing each kind of entry costs, for the kinds
 * being removed; one sentence per line, so no locale needs a joining space.
 */
function reclaimDescription(summaries: UnusedSummary[], t: Translate): ReactNode {
  const reasons = new Set(summaries.map((summary) => summary.reason));
  return [
    t('storage_reclaim_desc'),
    reasons.has('inactive-logs') ? t('storage_reclaim_inactive_logs_note') : null,
  ].filter(Boolean).map((sentence) => (
    <span key={sentence} className="mt-1.5 block first:mt-0">{sentence}</span>
  ));
}

function removalMessage(result: StorageRemovalResult, t: Translate): SettingsActionMessage {
  const failed = result.kept.filter((item) => item.reason === 'failed');
  const inUse = result.kept.filter((item) => item.reason !== 'failed');
  const parts = [
    result.removed.length > 0
      ? t('storage_removed', { count: result.removed.length, size: formatBytes(result.freedBytes) })
      : null,
    inUse.length > 0 ? t('storage_removed_kept', { count: inUse.length }) : null,
    failed.length > 0
      ? t('storage_remove_failed', { count: failed.length, detail: failed[0].detail ?? '' })
      : null,
  ].filter(Boolean);
  return {
    ok: failed.length === 0 && result.removed.length > 0,
    message: parts.join(' ') || t('storage_removed_nothing'),
    at: Date.now(),
  };
}

function crumbName(report: StorageUsageReport, path: string, t: Translate): string {
  const known = knownEntryKey(report.root, path);
  if (known) return t(known);
  return path.split(/[\\/]/).pop() ?? path;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
