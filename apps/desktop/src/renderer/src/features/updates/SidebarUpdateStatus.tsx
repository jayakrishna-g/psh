import { useEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation } from '@tanstack/react-query';
import { Check, CircleAlert, Download, Loader2, RefreshCw } from 'lucide-react';
import type { UpdaterStatus } from '@shared/updater-types';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { DropdownMenuItem } from '@/ui/dropdown-menu';
import { resolveUpdaterDisplayState } from '@/features/issues/update-display-state';
import { getElectronAPI } from '@/lib/rpc';
import { cn } from '@/lib/utils';
import { useUpdaterSnapshot } from '@/providers/host-state-provider';
import {
  normalizeSidebarUpdatePercent,
  sidebarUpdateAction,
  type SidebarUpdateAction,
} from './sidebar-update-state';

let sidebarAutoUpdateCheckStarted = false;

export type SidebarUpdater = {
  status: UpdaterStatus;
  label: string;
  error: string | null;
  progress: number | null;
  action: SidebarUpdateAction;
  pending: boolean;
  /** Checks, retries or restarts into the update, as the status calls for. */
  run: () => void;
  /** The restart confirmation; render it outside any menu. */
  confirmDialog: ReactNode;
};

/**
 * The app update lifecycle the sidebar owns: the first automatic check, the
 * reader's checks and retries, and restarting into a downloaded update. Call
 * it where it stays mounted (the footer, not its menu), so the automatic
 * check runs and the restart confirmation outlives the menu closing.
 */
export function useSidebarUpdater(): SidebarUpdater {
  const { t } = useTranslation('notifications');
  const { status, version, percent, error } = useUpdaterSnapshot();
  const { confirm, confirmDialog } = useConfirmDialog();

  useEffect(() => {
    if (sidebarAutoUpdateCheckStarted || status !== 'idle') return;
    sidebarAutoUpdateCheckStarted = true;
    void getElectronAPI()
      .updaterCheckNow({ userInitiated: false, startPeriodic: true })
      .catch(() => undefined);
  }, [status]);

  const {
    mutate: checkNow,
    error: checkError,
    isPending: checkPending,
    reset: resetCheck,
  } = useMutation({
    mutationFn: () => getElectronAPI().updaterCheckNow({ userInitiated: true }),
    retry: false,
  });
  const {
    mutate: installUpdate,
    error: installError,
    isPending: installPending,
    reset: resetInstall,
  } = useMutation({
    mutationFn: () => {
      if (!version) throw new Error(t('updates.no_version_available'));
      return getElectronAPI().updaterInstall(version);
    },
    retry: false,
  });

  const previousStatus = useRef(status);
  useEffect(() => {
    if (previousStatus.current === status) return;
    previousStatus.current = status;
    if (checkError) resetCheck();
    if (installError) resetInstall();
  }, [checkError, installError, resetCheck, resetInstall, status]);

  const display = resolveUpdaterDisplayState({
    status,
    ipcError: error,
    actionError: installError ?? checkError,
  });
  const progress = normalizeSidebarUpdatePercent(percent);
  const action = sidebarUpdateAction(display.status);

  const handleCheck = () => {
    if (checkPending) return;
    resetCheck();
    resetInstall();
    checkNow();
  };

  const handleRestart = async () => {
    if (installPending) return;
    const confirmed = await confirm({
      title: t('updates.restart_confirm_title'),
      description: t('updates.restart_confirm_message'),
      confirmLabel: t('updates.restart_to_update'),
    });
    if (confirmed) installUpdate();
  };

  const run = () => {
    if (action === 'restart') void handleRestart();
    else if (action === 'check' || action === 'retry') handleCheck();
  };

  return {
    status: display.status,
    label: updaterLabel(display.status, version, progress, t),
    error: display.error,
    progress,
    action,
    pending: checkPending || installPending,
    run,
    confirmDialog,
  };
}

/** The account menu's update entry: the live status, and the action it calls for. */
export function SidebarUpdateMenuItem({ updater }: { updater: SidebarUpdater }) {
  const { status, label, error, progress, action, pending, run } = updater;
  return (
    <DropdownMenuItem
      disabled={action === 'none' || pending}
      onSelect={(event) => {
        // A check reports back in place, so the menu stays open for it; a
        // restart closes it for its confirmation.
        if (action !== 'restart') event.preventDefault();
        run();
      }}
      className={cn(
        'relative data-disabled:opacity-100',
        status === 'error' && 'text-destructive',
        status === 'ready' && 'text-success',
        (status === 'available' || status === 'downloading') && 'text-primary',
      )}
    >
      <UpdaterStatusIcon status={status} pending={pending} />
      <span className="flex min-w-0 flex-col" aria-live="polite">
        <span className="truncate">{label}</span>
        {error && <span className="truncate text-xs text-muted-foreground">{error}</span>}
      </span>
      {status === 'downloading' && progress != null && (
        <span
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
          className="absolute inset-x-2 bottom-0.5 h-0.5 overflow-hidden rounded-full bg-border"
        >
          <span
            className="block h-full rounded-full bg-primary transition-[width] duration-300"
            style={{ width: `${progress}%` }}
          />
        </span>
      )}
    </DropdownMenuItem>
  );
}

function UpdaterStatusIcon({ status, pending }: { status: UpdaterStatus; pending: boolean }) {
  switch (status) {
    case 'checking':
      return <Loader2 className="animate-spin" />;
    case 'available':
      return <Download />;
    case 'downloading':
      return <Download className="animate-pulse" />;
    case 'ready':
      return <RefreshCw className={cn(pending && 'animate-spin')} />;
    case 'not_available':
      return <Check />;
    case 'error':
      return <CircleAlert />;
    case 'idle':
      return <RefreshCw className={cn(pending && 'animate-spin')} />;
  }
}

type Translate = ReturnType<typeof useTranslation<'notifications'>>['t'];

function updaterLabel(
  status: UpdaterStatus,
  version: string | null,
  percent: number | null,
  t: Translate,
): string {
  switch (status) {
    case 'idle':
      return t('updates.check_for_updates');
    case 'checking':
      return t('updates.checking');
    case 'available':
      return version ? t('updates.available_version', { version }) : t('updates.available');
    case 'downloading':
      return percent == null
        ? t('updates.downloading')
        : t('updates.downloading_progress', { percent });
    case 'ready':
      return t('updates.restart_to_update');
    case 'not_available':
      return t('updates.up_to_date');
    case 'error':
      return t('updates.failed');
  }
}
