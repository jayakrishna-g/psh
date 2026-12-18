import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Toaster, toast, useSonner, type ExternalToast } from 'sonner';
import {
  CircleAlertIcon,
  CircleArrowUpIcon,
  DownloadIcon,
  LoaderIcon,
  RefreshCwIcon,
  RotateCwIcon,
  WifiOffIcon,
  XIcon,
} from 'lucide-react';
import type { AppIssue } from '@shared/app-issues';
import { Button } from '@/ui/button';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { MENU_SURFACE_CLASS } from '@/ui/menu-surface';
import { useSavedThemeMode } from '@/hooks/use-saved-theme-mode';
import { getElectronAPI } from '@/lib/rpc';
import { cn } from '@/lib/utils';
import {
  postMessage,
  useConnectivityStatus,
  useRuntimeError,
  useRuntimeStatus,
  useUpdateRequired,
  useUpdaterSnapshot,
  useUser,
} from '@/providers/host-state-provider';
import { useCloudGatewayReachable } from '@/providers/cloud-account';
import { useActiveSpace } from '@/providers/space-provider';
import { IssueRecoveryActions } from '@/features/issues/IssueRecoveryActions';
import { dismissIssue, useIssues, useIssuesHydrated } from '@/features/issues/issue-store';
import { resolveUpdaterDisplayState } from '@/features/issues/update-display-state';
import { notificationCopy } from './notification-copy';
import { connectivityState } from '@/features/connectivity/connectivity-state';
import { clearAllNotifications, hasClearableNotifications } from './notification-actions';
import {
  DEFAULT_NOTIFICATION_POSITION,
  NETWORK_STATUS_TOAST_ID,
  type NotificationBlockers,
  selectIssuesToToast,
  shouldShowBlockingIssueBanner,
} from './notification-rules';
import { notify } from './notification-toast';
import {
  markToastRendered,
  type NotificationToastAction,
  type PublishedNotificationToast,
  usePublishedNotificationToasts,
} from './notification-store';
import { settle } from '@/lib/settle';

const NETWORK_STATUS_TOASTER_ID = 'network-status';
type NetworkRetryFeedback = 'idle' | 'checking' | 'unreachable' | 'failed';

/**
 * Sonner paints toasts from its own light and dark palettes; this points it
 * at the floating panel's tokens instead, as menus use them. Its close button
 * reads the grey steps, so those follow too. The lift, frosting, quiet
 * description and status colours are in globals.css.
 */
const TOASTER_STYLE = {
  fontFamily: 'var(--font-sans)',
  // T3 Code's dropdown-glass fill and edge; globals.css adds the blur and lift.
  '--normal-bg': 'color-mix(in srgb, var(--popover) 18%, color-mix(in srgb, var(--popover) var(--glass-opacity), transparent))',
  '--normal-bg-hover': 'var(--muted)',
  '--normal-border': 'color-mix(in srgb, var(--contrast-foreground) 10%, transparent)',
  '--normal-border-hover': 'color-mix(in srgb, var(--contrast-foreground) 10%, transparent)',
  '--normal-text': 'var(--popover-foreground)',
  '--gray2': 'var(--muted)',
  '--gray4': 'var(--border-strong)',
  '--gray5': 'var(--border-strong)',
  '--gray12': 'var(--popover-foreground)',
  '--border-radius': 'calc(var(--radius) + 2px)',
} as React.CSSProperties;

export function AppNotificationCenter() {
  const { toasts } = useSonner();
  const gatewayReachable = useCloudGatewayReachable();
  const { activeSpace, isReady: spacesReady } = useActiveSpace();
  const user = useUser();
  const runtimeStatus = useRuntimeStatus();
  const updateRequired = useUpdateRequired();
  const localNetworkVisible = spacesReady && activeSpace.kind === 'local' && runtimeStatus === 'ready' && !updateRequired;
  const networkScope = JSON.stringify([user?.id ?? user?.email ?? user?.username ?? user?.open_id, activeSpace.id, activeSpace.runtimeUrl]);
  const protectedToastIds = useMemo(
    () => (gatewayReachable || !localNetworkVisible ? new Set<string | number>() : new Set<string | number>([NETWORK_STATUS_TOAST_ID])),
    [gatewayReachable, localNetworkVisible],
  );
  const toastIds = useMemo(() => toasts.map((item) => item.id), [toasts]);
  const hasClearableToasts = hasClearableNotifications(toastIds, protectedToastIds);
  const themeMode = useSavedThemeMode();

  return (
    <>
      <AppLifecycleNotificationBridge />
      <IssueToastBridge />
      <PublishedToastBridge />
      {localNetworkVisible && <NetworkStatusToastBridge key={networkScope} />}
      <GlobalBlockerSurface />
      <Toaster
        position={DEFAULT_NOTIFICATION_POSITION}
        theme={themeMode}
        style={TOASTER_STYLE}
        closeButton
        offset={{ bottom: 56, right: 16 }}
      />
      <Toaster
        id={NETWORK_STATUS_TOASTER_ID}
        position="top-center"
        theme={themeMode}
        style={TOASTER_STYLE}
        closeButton={false}
        visibleToasts={1}
        offset={{ top: 24 }}
      />
      {hasClearableToasts && (
        <button
          type="button"
          className={cn(
            MENU_SURFACE_CLASS,
            'fixed bottom-3 right-3 z-90 rounded-md px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground',
          )}
          onClick={() => clearAllNotifications(toast.dismiss, toastIds, protectedToastIds)}
        >
          {notificationCopy.common.clearAll}
        </button>
      )}
    </>
  );
}

function AppLifecycleNotificationBridge() {
  const checked = useRef(false);

  useEffect(() => {
    if (checked.current) return;
    checked.current = true;

    let cancelled = false;
    const showPendingNotification = async () => {
      const notification = await getElectronAPI().getPendingAppLifecycleNotification();
      if (cancelled || !notification) return;

      if (notification.kind === 'app-updated') {
        notify.success(notificationCopy.updates.appUpdatedTitle, {
          id: notification.id,
          description: notificationCopy.updates.appUpdatedDescription(notification.version),
        });
      }

      await getElectronAPI().markAppLifecycleNotificationShown(notification.id);
    };

    void showPendingNotification().catch(() => {
      checked.current = false;
    });

    return () => {
      cancelled = true;
    };
  }, []);

  return null;
}

function PublishedToastBridge() {
  const published = usePublishedNotificationToasts();
  const rendered = useRef(new Set<string>());

  useEffect(() => {
    for (const item of published) {
      const renderKey = `${String(item.id)}:${item.sequence}`;
      if (rendered.current.has(renderKey)) continue;
      rendered.current.add(renderKey);
      showPublishedToast(item);
      markToastRendered(item.id, item.sequence);
    }
  }, [published]);

  return null;
}

function showPublishedToast(item: PublishedNotificationToast): void {
  const options: ExternalToast = item.options as ExternalToast;
  switch (item.tone) {
    case 'success':
      toast.success(item.message, options);
      return;
    case 'info':
      toast.info(item.message, options);
      return;
    case 'warning':
      toast.warning(item.message, options);
      return;
    case 'danger':
      toast.error(item.message, options);
      return;
  }
}

function IssueToastBridge() {
  const issues = useIssues();
  const hydrated = useIssuesHydrated();
  const gatewayReachable = useCloudGatewayReachable();
  const updateRequired = useUpdateRequired();
  const runtimeStatus = useRuntimeStatus();
  const runtimeError = useRuntimeError();
  const user = useUser();
  const shown = useRef(new Set<string>());
  const seeded = useRef(false);

  const blockers = useMemo<NotificationBlockers>(() => ({
    gatewayReachable,
    updateRequired: Boolean(updateRequired),
    runtimeErrorVisible: !user && runtimeStatus === 'error' && Boolean(runtimeError),
    localRuntimeIssuesInline: Boolean(user),
  }), [gatewayReachable, runtimeError, runtimeStatus, updateRequired, user]);

  useEffect(() => {
    if (!hydrated) return;
    const isSeedPass = !seeded.current;
    seeded.current = true;
    for (const issue of selectIssuesToToast(issues, blockers, shown.current, isSeedPass)) {
      showIssueToast(issue);
    }
  }, [blockers, issues, hydrated]);

  return null;
}

function showIssueToast(issue: AppIssue): void {
  const key = issue.dedupeKey ?? issue.id;
  const options = {
    id: `issue:${key}`,
    description: issue.message,
    action: issueAction(issue),
  };

  if (issue.severity === 'warning') {
    notify.warning(issue.title, options);
  } else if (issue.severity === 'info') {
    notify.info(issue.title, options);
  } else {
    notify.danger(issue.title, options);
  }
}

function issueAction(issue: AppIssue): NotificationToastAction | undefined {
  const action = issue.actions.find((candidate) => candidate.id !== 'issue.dismiss') ?? issue.actions[0];
  if (!action) return undefined;

  return {
    label: action.label,
    onClick: async () => {
      const result = await getElectronAPI().runIssueAction({
        id: action.id,
        issueId: issue.id,
        payload: action.payload,
      });
      if (result.ok && result.dismissIssue) {
        await dismissIssue(issue.id);
      }
      if (!result.ok) {
        notify.danger(result.error);
      }
    },
  };
}

function NetworkStatusToastBridge() {
  const gatewayReachable = useCloudGatewayReachable();
  const connectivity = useConnectivityStatus();
  const connectivityKey = connectivityState(connectivity, gatewayReachable, 'gateway');
  const [visible, setVisible] = useState(false);
  const [retryFeedback, setRetryFeedback] = useState<NetworkRetryFeedback>('idle');
  const retrying = retryFeedback === 'checking';
  const generation = useRef(0);
  const pending = useRef(false);
  useEffect(() => () => { generation.current += 1; }, []);

  const retryNetworkCheck = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    const attempt = generation.current;
    setRetryFeedback('checking');
    const settled = await settle(async () => {
      const reachable = await getElectronAPI().retryNetworkCheck();
      if (attempt !== generation.current) return;
      if (reachable) {
        setRetryFeedback('idle');
        notify.success(notificationCopy.network.restoredTitle, {
          description: notificationCopy.network.restoredMessage,
        });
      } else {
        setRetryFeedback('unreachable');
      }
    });
    if (!settled.ok) {
      if (attempt === generation.current) setRetryFeedback('failed');
    }
    pending.current = false;
  }, []);

  useEffect(() => {
    if (gatewayReachable) {
      setVisible(false);
      setRetryFeedback('idle');
      toast.dismiss(NETWORK_STATUS_TOAST_ID);
      return;
    }

    const timer = window.setTimeout(() => setVisible(true), 2_000);
    return () => window.clearTimeout(timer);
  }, [gatewayReachable]);

  useEffect(() => {
    if (!visible || gatewayReachable) {
      toast.dismiss(NETWORK_STATUS_TOAST_ID);
      return;
    }

    const title = retrying
      ? notificationCopy.network.title('checking')
      : notificationCopy.network.title(connectivityKey);
    const message = retryFeedback === 'checking'
      ? notificationCopy.network.checkingMessage
      : retryFeedback === 'unreachable'
        ? notificationCopy.network.stillUnavailable
        : retryFeedback === 'failed'
          ? notificationCopy.network.checkFailed
          : notificationCopy.network.message(connectivityKey);

    toast.custom(() => (
      <div
        className={cn(
          MENU_SURFACE_CLASS,
          'flex items-center gap-2 px-3 py-2 text-sm border-destructive/40 dark:border-destructive/40',
        )}
      >
        {retrying
          ? <LoaderIcon className="size-4 shrink-0 animate-spin text-primary" />
          : <WifiOffIcon className="size-4 shrink-0 text-destructive" />}
        <div className="min-w-0">
          <div className="text-sm font-medium">
            {title}
          </div>
          <div className="max-w-xs truncate text-xs text-muted-foreground">
            {message}
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="ml-1 h-7 gap-1.5 px-2 text-xs"
          disabled={retrying}
          onClick={() => void retryNetworkCheck()}
        >
          <RefreshCwIcon className={retrying ? 'size-3.5 animate-spin' : 'size-3.5'} />
          {retrying ? notificationCopy.network.checkingAction : notificationCopy.common.retry}
        </Button>
      </div>
    ), {
      id: NETWORK_STATUS_TOAST_ID,
      toasterId: NETWORK_STATUS_TOASTER_ID,
      duration: Number.POSITIVE_INFINITY,
      dismissible: false,
      closeButton: false,
    });
  }, [connectivityKey, gatewayReachable, retryFeedback, retryNetworkCheck, retrying, visible]);

  useEffect(() => () => {
    toast.dismiss(NETWORK_STATUS_TOAST_ID);
  }, []);

  return null;
}

function GlobalBlockerSurface() {
  const updateRequired = useUpdateRequired();
  const updater = useUpdaterSnapshot();
  const runtimeStatus = useRuntimeStatus();
  const runtimeError = useRuntimeError();
  const user = useUser();
  const gatewayReachable = useCloudGatewayReachable();
  const issues = useIssues();
  const { confirm, confirmDialog } = useConfirmDialog();

  const check = useMutation({
    mutationFn: () => getElectronAPI().updaterCheckNow(),
    retry: false,
  });

  const install = useMutation({
    mutationFn: () => {
      if (!updater.version) throw new Error(notificationCopy.updates.noVersionAvailable);
      return getElectronAPI().updaterInstall(updater.version);
    },
    retry: false,
  });
  const previousUpdaterStatus = useRef(updater.status);
  const autoCheckUpdateRequiredRef = useRef<string | null>(null);

  useEffect(() => {
    if (!updateRequired) {
      autoCheckUpdateRequiredRef.current = null;
      return;
    }
    if (autoCheckUpdateRequiredRef.current === updateRequired) return;
    if (!check.isIdle || updater.status !== 'idle') return;
    autoCheckUpdateRequiredRef.current = updateRequired;
    const timer = window.setTimeout(() => {
      check.mutate();
    }, 2_000);
    return () => window.clearTimeout(timer);
  }, [updateRequired, updater.status, check.isIdle]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (previousUpdaterStatus.current === updater.status) return;
    previousUpdaterStatus.current = updater.status;
    if (check.error) check.reset();
    if (install.error) install.reset();
  }, [updater.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const blockers = useMemo<NotificationBlockers>(() => ({
    gatewayReachable,
    updateRequired: Boolean(updateRequired),
    runtimeErrorVisible: !user && runtimeStatus === 'error' && Boolean(runtimeError),
    localRuntimeIssuesInline: Boolean(user),
  }), [gatewayReachable, runtimeError, runtimeStatus, updateRequired, user]);
  const issue = useMemo(
    () => issues.find((candidate) => shouldShowBlockingIssueBanner(candidate, blockers)) ?? null,
    [blockers, issues],
  );

  const actionError = install.error ?? check.error;
  const actionPending = check.isPending || install.isPending;
  const updateDisplay = resolveUpdaterDisplayState({
    status: updater.status,
    ipcError: updater.error,
    actionError,
  });
  const confirmRestartAndInstall = useCallback(async () => {
    const confirmed = await confirm({
      title: notificationCopy.updates.restartConfirmTitle,
      description: notificationCopy.updates.restartConfirmMessage,
      confirmLabel: notificationCopy.updates.restartToUpdate,
    });
    if (confirmed) install.mutate();
  }, [confirm, install]);

  if (updateRequired) {
    return (
      <>
        <CenteredBlockerOverlay>
          <div className="flex size-16 items-center justify-center rounded-full bg-warning/10">
            <CircleArrowUpIcon className="size-8 text-warning" />
          </div>
          <BlockerCopy title={notificationCopy.updates.requiredTitle} message={updateRequired} />
          <UpdateBlockerAction
            updaterStatus={updateDisplay.status}
            version={updater.version}
            percent={updater.percent}
            error={updateDisplay.error}
            onInstall={() => {
              if (updateDisplay.status === 'ready') {
                void confirmRestartAndInstall();
                return;
              }
              install.mutate();
            }}
            onRetry={() => {
              install.reset();
              check.mutate();
            }}
            disabled={actionPending}
          />
        </CenteredBlockerOverlay>
        {confirmDialog}
      </>
    );
  }

  if (issue) {
    return <IssueBlocker key={JSON.stringify([issue.id, issue.createdAt])} issue={issue} />;
  }

  if (!user && runtimeStatus === 'error' && runtimeError) {
    return (
      <CenteredBlockerOverlay>
        <div className="flex size-16 items-center justify-center rounded-full bg-destructive/10">
          <CircleAlertIcon className="size-8 text-destructive" />
        </div>
        <BlockerCopy title={notificationCopy.runtime.errorTitle} message={runtimeError} />
        <Button variant="outline" size="sm" className="gap-2" onClick={() => postMessage({ type: 'restartRuntime' })}>
          <RefreshCwIcon className="size-4" />
          {notificationCopy.runtime.restartRuntimeTitle}
        </Button>
      </CenteredBlockerOverlay>
    );
  }

  return null;
}

function CenteredBlockerOverlay({ children }: { children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-100 flex items-center justify-center bg-background/60 backdrop-blur-xs">
      <div className="mx-6 flex max-w-md flex-col items-center gap-5 rounded-lg border border-border/60 bg-background/95 px-10 py-10 shadow-2xl shadow-black/10">
        {children}
      </div>
    </div>
  );
}

function BlockerCopy({ title, message }: { title: string; message: string }) {
  return (
    <div className="text-center">
      <h2 className="text-base font-semibold tracking-tight">{title}</h2>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{message}</p>
    </div>
  );
}

function UpdateBlockerAction({
  updaterStatus,
  version,
  percent,
  error,
  onInstall,
  onRetry,
  disabled,
}: {
  updaterStatus: string;
  version: string | null;
  percent: number | null;
  error: string | null;
  onInstall: () => void;
  onRetry: () => void;
  disabled: boolean;
}) {
  switch (updaterStatus) {
    case 'available':
      return (
        <>
          <p className="text-center text-sm text-muted-foreground">
            {notificationCopy.updates.versionAvailable(version)}
          </p>
          <Button onClick={onInstall} disabled={disabled} className="mt-1 gap-2">
            <DownloadIcon className="size-4" />
            {notificationCopy.updates.downloadUpdate}
          </Button>
        </>
      );

    case 'downloading':
      return (
        <div className="flex w-full flex-col items-center gap-3">
          <div className="flex items-center gap-2">
            <LoaderIcon className="size-4 animate-spin text-primary" />
            <span className="text-sm text-muted-foreground">
              {notificationCopy.updates.downloading(version)}
            </span>
            {percent != null && (
              <span className="text-sm font-medium tabular-nums">{percent}%</span>
            )}
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-all duration-300"
              style={{ width: `${percent ?? 0}%` }}
            />
          </div>
        </div>
      );

    case 'ready':
      return (
        <Button onClick={onInstall} disabled={disabled} className="mt-1 gap-2">
          <RotateCwIcon className="size-4" />
          {notificationCopy.updates.restartToUpdate}
        </Button>
      );

    case 'error':
      return (
        <>
          <div className="flex items-center gap-2 text-destructive">
            <XIcon className="size-4 shrink-0" />
            <span className="text-sm">{error || notificationCopy.updates.failed}</span>
          </div>
          <Button variant="secondary" onClick={onRetry} disabled={disabled} className="mt-1 gap-2">
            <RefreshCwIcon className="size-4" />
            {notificationCopy.common.retry}
          </Button>
        </>
      );

    case 'not_available':
      return (
        <>
          <p className="text-center text-sm text-muted-foreground">
            {notificationCopy.updates.noUpdateAvailable}
          </p>
          <Button variant="secondary" onClick={onRetry} disabled={disabled} className="mt-1 gap-2">
            <RotateCwIcon className="size-4" />
            {notificationCopy.updates.checkAgain}
          </Button>
        </>
      );

    default:
      return (
        <>
          <Button disabled className="mt-1 gap-2">
            <LoaderIcon className="size-4 animate-spin" />
            {notificationCopy.updates.checking}
          </Button>
          <p className="text-center text-xs text-muted-foreground/50">
            {notificationCopy.updates.rollingOutHint}
          </p>
        </>
      );
  }
}

function IssueBlocker({ issue }: { issue: AppIssue }) {
  return (
      <CenteredBlockerOverlay>
        <div className="flex size-16 items-center justify-center rounded-full bg-destructive/10">
          <CircleAlertIcon className="size-8 text-destructive" />
        </div>
        <BlockerCopy title={issue.title} message={issue.message} />
        {issue.requestId && (
          <div className="font-mono text-xs text-muted-foreground">
            {notificationCopy.runtime.requestIdPrefix} {issue.requestId}
          </div>
        )}
        <IssueRecoveryActions issue={issue} layer="global-blocker" />
      </CenteredBlockerOverlay>
  );
}
