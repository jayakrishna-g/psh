/// <reference types="vite/client" />
import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { ErrorBoundary } from 'react-error-boundary';
import { configureRuntimeClientIdentity } from 'zod-runtime-bindings/client-identity';
import { initializeChatUiPersistence } from '@/chat-dock/chat-ui-store';
import {
  HostStateProvider,
  useUser,
} from '@/providers/host-state-provider';
import { IssueStoreProvider } from '@/features/issues/issue-store';
import { installRendererIssueCapture } from '@/features/issues/renderer-error-capture';
import { AppNotificationCenter } from '@/features/notifications/AppNotificationCenter';
import { initializeNotificationConsumers } from '@/features/notifications/initialize-notification-consumers';
import { installDockControlListener } from '@/chat-dock/surface-command-listener';
import { installForwardedKeyListener } from '@/lib/forwarded-keys';
import { trackRecentChats } from '@/features/chat/state/recent-chats';
import { router } from './router';
import i18n, { i18nReady } from '@/lib/i18n';
import { initTheme } from '@/lib/themes';
import { applyFontPrefs } from '@/lib/fonts';
import { applyAppearancePreference } from '@/lib/theme/appearance';
import { getElectronAPI } from '@/lib/rpc';
import { desktopTelemetryProperties, schedulerMetricCapture } from '@/lib/desktop-telemetry';
import { desktopStreamRegistry } from '@/lib/desktop-stream-manager';
import { installMovedWorkspaceRecovery } from '@/lib/moved-workspaces';
import { installWorkspaceMoveReplay } from '@/lib/workspace-moves';
import { moveDockPanelsToWorkspace } from '@/chat-dock/dock-actions';
import { installRendererPreferenceStorageSync, useRendererPreferencesStore } from '@/state/preferences-store';
import { installUnreadActivityStorageSync, useUnreadChatsStore } from '@/state/unread-chats-store';
import { registerUnreadCursorPublisher } from '@/features/notifications/consumers/unread-cursor-publisher';
import { AnalyticsProvider, useAnalytics } from '@/lib/analytics';
import { SpaceProvider } from '@/providers/space-provider';
import { settleSync } from '@/lib/settle';
import '@xterm/xterm/css/xterm.css';
import './globals.css';

// Renderer-side structured logging (sends logs to main process via IPC)
import 'electron-log/renderer';

// Apply saved preferences immediately (before React mounts)
const windowKind = getElectronAPI().windowKind;
const isMainWindow = windowKind === 'main';
void useUnreadChatsStore.getState().setUserId(null);
const disposeUnreadSync = installUnreadActivityStorageSync(window);
window.addEventListener('beforeunload', disposeUnreadSync, { once: true });
if (import.meta.hot) import.meta.hot.dispose(disposeUnreadSync);
// Keep complete class names here: Tailwind removes dynamically assembled
// selectors from @layer base, leaving auxiliary windows with an opaque body.
if (windowKind === 'ghost') document.documentElement.classList.add('zod-ghost-window');
if (windowKind === 'pet') document.documentElement.classList.add('zod-pet-window');
const disposePreferenceSync = installRendererPreferenceStorageSync(window);
window.addEventListener('beforeunload', disposePreferenceSync, { once: true });
if (import.meta.hot) import.meta.hot.dispose(disposePreferenceSync);
initTheme();
applyFontPrefs();
applyAppearancePreference(document.documentElement, useRendererPreferencesStore.getState().appearance);
installRendererIssueCapture();
initializeChatUiPersistence();
if (isMainWindow) {
  installDockControlListener();
  // Ctrl+Tab and the chats it walks belong to the main window.
  installForwardedKeyListener();
  trackRecentChats();
}

let desktopClientVersion = '0.0.0';

function currentDesktopTelemetryProperties(): Record<string, string> {
  return desktopTelemetryProperties(desktopClientVersion);
}

// Wait for i18n initialization before creating QueryClient
// (notifications and error messages may depend on translations)
await i18nReady;
if (isMainWindow || windowKind === 'pet' || windowKind === 'ghost') {
  const disposeNotificationConsumers = initializeNotificationConsumers(undefined, { native: isMainWindow });
  window.addEventListener('beforeunload', disposeNotificationConsumers, { once: true });
  if (import.meta.hot) import.meta.hot.dispose(disposeNotificationConsumers);
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5 * 60 * 1000,  // 5 minutes (matches web client)
      gcTime: 10 * 60 * 1000,    // 10 minutes (matches web client)
      retry: (failureCount, error: unknown) => {
        // Don't retry on 4xx errors
        if (error && typeof error === 'object' && 'status' in error) {
          const status = (error as { status: number }).status;
          if (status >= 400 && status < 500) return false;
        }
        return failureCount < 3;
      },
      refetchOnWindowFocus: true,
    },
  },
});
installMovedWorkspaceRecovery(queryClient, (workspaceId) => getElectronAPI().followMovedWorkspace(workspaceId));
installWorkspaceMoveReplay(getElectronAPI(), [(from, to) => { moveDockPanelsToWorkspace(from, to); }]);

function ErrorFallback({ error, resetErrorBoundary }: { error: unknown; resetErrorBoundary: () => void }) {
  const message = error instanceof Error ? error.message : String(error);
  // Use i18n.t directly since ErrorFallback renders outside the React tree
  // where useTranslation would normally work. i18n is already initialized
  // by the time ErrorFallback can render.
  const title = i18n.t('errors:generic') || 'Something went wrong';
  const retryLabel = i18n.t('common:try_again') || 'Try again';
  return (
    <div className="flex h-screen items-center justify-center bg-background text-foreground">
      <div className="max-w-md space-y-4 p-8 text-center">
        <h2 className="text-base font-semibold">{title}</h2>
        <p className="text-sm text-muted-foreground">{message}</p>
        <button
          onClick={resetErrorBoundary}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
        >
          {retryLabel}
        </button>
      </div>
    </div>
  );
}

async function configureDesktopClientIdentity(): Promise<void> {
  try {
    const identity = await getElectronAPI().getClientIdentity();
    desktopClientVersion = identity.version;
    configureRuntimeClientIdentity(identity);
  } catch (error) {
    console.warn('[desktop] failed to configure runtime client identity', error);
  }
}

function renderApp(): void {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <AnalyticsProvider
        onLoaded={(posthog) => {
          posthog.register(currentDesktopTelemetryProperties());
        }}
      >
        <ErrorBoundary FallbackComponent={ErrorFallback}>
          <QueryClientProvider client={queryClient}>
            <IssueStoreProvider>
              <HostStateProvider>
                <SpaceProvider>
                  <DesktopSessionEffects />
                  {isMainWindow && <SchedulerMetricsCapture />}
                  <RouterProvider router={router} />
                  {isMainWindow && <AppNotificationCenter />}
                </SpaceProvider>
              </HostStateProvider>
            </IssueStoreProvider>
          </QueryClientProvider>
        </ErrorBoundary>
      </AnalyticsProvider>
    </React.StrictMode>,
  );
}

// Runtime scheduler job runs, one `scheduler_job_run` event each. The runtime
// may not send telemetry itself, so it broadcasts its job counters and the
// desktop captures them, the way Codex reports its codex.memory.* counters.
// Mounted in the main window only: every window has its own socket, and each
// would capture the same run again. Only allowlisted fields leave
// (schedulerMetricCapture).
function SchedulerMetricsCapture(): null {
  const posthog = useAnalytics();

  React.useEffect(
    () =>
      desktopStreamRegistry.onSchedulerMetric((event) => {
        const capture = schedulerMetricCapture(event);
        if (!capture) return;
        // Analytics must never block the desktop shell.
        settleSync(() => {
          posthog?.capture(capture.event, capture.properties);
        });
      }),
    [posthog],
  );

  return null;
}

// Tracks per-session identity side-effects: identify on login, and on logout
// reset analytics + drop cached data so the next user never inherits it.
function DesktopSessionEffects(): null {
  const posthog = useAnalytics();
  const user = useUser();
  const wasIdentified = React.useRef(false);
  const previousUserId = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (!user?.id || (!isMainWindow && windowKind !== 'pet' && windowKind !== 'ghost')) return;
    return registerUnreadCursorPublisher(user.id, (chats, owner, revision) =>
      getElectronAPI().updateTrayUnreadChats(chats, owner, revision));
  }, [user?.id]);

  // Shared by every renderer, including Ghost outside the main app's auth route.
  React.useLayoutEffect(() => {
    const userId = user?.id ?? null;
    void useUnreadChatsStore.getState().setUserId(userId);
    if (previousUserId.current !== null && previousUserId.current !== userId) {
      queryClient.clear();
      desktopStreamRegistry.disconnectAll();
    }
    previousUserId.current = userId;
  }, [user?.id]);

  React.useEffect(() => {
    if (!isMainWindow) return;
    // Analytics must never block the desktop shell.
    settleSync(() => {
      posthog?.register(currentDesktopTelemetryProperties());
    });
  }, [posthog]);

  React.useEffect(() => {
    if (!isMainWindow) return;
    if (user?.id) {
      wasIdentified.current = true;
      const userId = user.id;
      // Analytics and feature flag refresh must never block the desktop shell.
      settleSync(() => {
        posthog?.identify(userId, {
          email: user.email,
          name: user.name ?? user.username,
        });
        posthog?.reloadFeatureFlags?.();
      });
      return;
    }
    // user.id cleared. Only act on a real login→logout transition so we don't
    // reset on the initial pre-login render.
    if (!wasIdentified.current) return;
    wasIdentified.current = false;
    // Detach the analytics identity so post-logout events aren't attributed
    // to the account that just signed out; never block the shell.
    settleSync(() => {
      posthog?.reset();
      posthog?.register(currentDesktopTelemetryProperties());
    });
  }, [posthog, user?.email, user?.id, user?.name, user?.username]);

  return null;
}

void configureDesktopClientIdentity().finally(renderApp);
