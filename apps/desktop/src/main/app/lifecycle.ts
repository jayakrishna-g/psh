import { chatRoute } from '../../shared/chat-route.js';
import {
  app,
  BrowserWindow,
  dialog,
  powerMonitor,
  powerSaveBlocker,
  session,
} from 'electron';
import log from 'electron-log/main.js';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type Store from 'electron-store';
import { fetchRuntimeActivity, variant } from 'zod-runtime-bindings/node';
import { desktopFetch } from '../net/desktop-fetch.js';
import type { DesktopStoreSchema } from '../config/store.js';
import { normalizeIssue } from '../issues/issue-normalizer.js';
import type { IssueStore } from '../issues/issue-store.js';
import { createElectronStoreSecretPayloadCache } from '../services/secret-cache.js';
import type { FilesystemService } from '../services/filesystem.js';
import type { RouteService } from '../services/route/index.js';
import { ptyManager } from '../pty/pty-manager.js';
import { checkForDesktopUpdates, setupUpdater } from '../updater/index.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import {
  macQuitActionForResponse,
  macQuitChoiceOptions,
  type MacQuitAction,
} from './mac-quit-choice.js';
import { refreshAutostartRegistration, type AutostartController } from './autostart.js';
import type { EarlyWorkspaceOpenEvent } from './workspace-open-capture.js';
import { WorkspaceOpenController } from './workspace-open-controller.js';
import { AppPowerSaveBlocker, RuntimePowerPolicy } from './power-save-blocker.js';
import { IPC } from '../../shared/channels.js';
import { settingsPath } from '../../shared/settings-sections.js';
import { installAppMenu } from './app-menu.js';
import { installWindowTheme, windowBackground } from './window-theme.js';
import { installZodFileProtocol } from './protocol.js';
import { installRuntimeAttachmentRequests } from './runtime-attachment-requests.js';
import { QuitCleanupCoordinator } from './quit-cleanup.js';
import { RuntimeTrayController } from './runtime-tray.js';
import { TrayActivityState } from './tray-activity.js';
import { RuntimeActivityReader, type RuntimeTaskObservation } from './runtime-task-activity.js';
import { createMainWindow, loadMainWindow } from './window.js';
import { runtimeHomePaths } from '../runtime/runtime-paths.js';
import { rememberRecentFolder } from '../workspaces/recent-folders.js';
import {
  parseWorkspaceDeepLink,
  parseWorkspaceOpenRequest,
  resolveWorkspaceDirectory,
  workspaceProtocolScheme,
} from './workspace-open.js';
import type { TrayChatActivityItem } from '../../shared/runtime-host-types.js';

export type LifecycleDeps = {
  orchestrator: Orchestrator;
  issueStore: IssueStore;
  store: Store<DesktopStoreSchema>;
  filesystemService: FilesystemService;
  setMainWindow: (win: BrowserWindow | null) => void;
  getMainWindow: () => BrowserWindow | null;
  isOnboardingComplete: () => boolean;
  routeService: RouteService;
  autostartController: AutostartController;
  isBackgroundLaunch: boolean;
  initialWorkspaceOpenEvents?: EarlyWorkspaceOpenEvent[];
  /** Whether this process already holds the single-instance lock (taken at the start of startup). */
  singleInstanceLock?: boolean;
  beforeRuntimeStart?: () => Promise<void>;
  onAppStarted?: () => void;
  onSystemResume?: () => Promise<void> | void;
  onBeforeQuit?: () => Promise<void> | void;
  onBeforeQuitAndInstall?: () => Promise<void> | void;
  onQuitAndInstallError?: () => Promise<void> | void;
  onRuntimeActivity?: (observation: RuntimeTaskObservation) => void;
};

export type AppLifecycleController = {
  ensureMainWindow(): BrowserWindow;
  setAuxiliaryWindowOpen(open: boolean): void;
  setTrayUnreadChats(chats: TrayChatActivityItem[]): void;
  openChatInDesktop(workspaceId: string, chatId: string, reason?: string): void;
};

export function setupAppLifecycle(deps: LifecycleDeps): AppLifecycleController {
  const {
    orchestrator,
    issueStore,
    store,
    filesystemService,
    setMainWindow,
    getMainWindow,
    isOnboardingComplete,
    routeService,
    autostartController,
    isBackgroundLaunch,
    initialWorkspaceOpenEvents = [],
    singleInstanceLock,
    beforeRuntimeStart,
    onAppStarted,
    onSystemResume,
    onBeforeQuit,
    onBeforeQuitAndInstall,
    onQuitAndInstallError,
    onRuntimeActivity,
  } = deps;

  // Runtime asset extraction does not need the desktop MCP host, so begin it
  // independently and overlap it with host startup plus renderer loading. The
  // daemon itself still waits for both prerequisites because its environment
  // needs the desktop MCP URL/token.
  let desktopMcpReady: Promise<void> | undefined;
  let systemResumeRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  const appPowerSaveBlocker = new AppPowerSaveBlocker(powerSaveBlocker);
  const runtimePowerPolicy = new RuntimePowerPolicy(appPowerSaveBlocker);
  let runtimeTray: RuntimeTrayController | null = null;
  let runtimeActivityTimer: ReturnType<typeof setInterval> | null = null;
  let shutdownInProgress = false;
  const runtimeActivityReader = new RuntimeActivityReader({
    getUserId: () => orchestrator.getAuthenticatedUserId(),
    getRuntimeUrls: () => orchestrator.getRuntimeActivityUrls(),
    isStopped: () => shutdownInProgress,
    onUserChanged: (listener) => orchestrator.onAuthenticatedUserChanged(listener),
    fetchActivity: (url) => fetchRuntimeActivity(url, desktopFetch, 2_000),
  });
  let completeQuitRequested = false;
  let macQuitChoiceInFlight = false;
  const workspaceUrlScheme = workspaceProtocolScheme(variant.appId);
  // An account change resets the tray to that account's own activity.
  const trayActivity = new TrayActivityState(
    store,
    orchestrator.getAuthenticatedUserId(),
    (activity) => runtimeTray?.setActivitySummary(activity),
  );
  const unsubscribeTrayUser = orchestrator.onAuthenticatedUserChanged(() => {
    trayActivity.setUser(orchestrator.getAuthenticatedUserId());
  });

  // The tray IPC accepts lists only from the signed-in account's renderers.
  const setTrayUnreadChats = (chats: TrayChatActivityItem[]): void => {
    const userId = orchestrator.getAuthenticatedUserId();
    if (userId) trayActivity.setUnread(userId, chats);
  };

  const setRuntimeActivityChats = (
    running: TrayChatActivityItem[],
    waitingForInput: TrayChatActivityItem[],
  ): void => {
    trayActivity.setRuntime(running, waitingForInput);
  };

  const syncRuntimeActivity = async (): Promise<void> => {
    const observation = await runtimeActivityReader.read();
    if (!observation) return;
    runtimePowerPolicy.setRuntimeActivityObservation(observation.active);
    onRuntimeActivity?.(observation);
    if (observation.tasks) setRuntimeActivityChats(observation.tasks.running, observation.tasks.waitingForInput);
  };

  const quitCleanup = new QuitCleanupCoordinator(
    async () => {
      if (systemResumeRecoveryTimer) {
        clearTimeout(systemResumeRecoveryTimer);
        systemResumeRecoveryTimer = null;
      }
      shutdownInProgress = true;
      runtimePowerPolicy.stop();
      ptyManager.killAll();
      await onBeforeQuit?.();
    },
    (error) => {
      log.warn('[lifecycle] Failed to clean up before quit:', error);
    },
  );

  const keepRunningInBackground = (): void => {
    const mainWindow = getMainWindow();
    for (const win of BrowserWindow.getAllWindows()) {
      if (win !== mainWindow && !win.isDestroyed()) win.hide();
    }
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
    if (process.platform === 'darwin') app.dock?.hide();
  };

  const showMacQuitChoice = async (
    backgroundAvailable: boolean,
  ): Promise<MacQuitAction> => {
    // An app-modal alert remains visible even when the main window is hidden
    // on another macOS Space. A window-attached sheet can be invisible there.
    const result = await dialog.showMessageBox(
      macQuitChoiceOptions(variant.appName, backgroundAvailable),
    );
    return macQuitActionForResponse(result.response, backgroundAvailable);
  };

  const beginCompleteQuit = (): void => {
    if (quitCleanup.hasStarted()) return;
    void quitCleanup.run()
      .then(() => orchestrator.prepareForQuit())
      .finally(() => {
        quitCleanup.markComplete();
        app.quit();
      });
  };

  const requestCompleteQuit = (): void => {
    completeQuitRequested = true;
    app.quit();
  };

  const scheduleSystemResumeRecovery = (): void => {
    if (!onSystemResume || quitCleanup.hasStarted()) return;
    if (systemResumeRecoveryTimer) clearTimeout(systemResumeRecoveryTimer);
    systemResumeRecoveryTimer = setTimeout(() => {
      systemResumeRecoveryTimer = null;
      void Promise.resolve().then(() => onSystemResume()).catch((error) => {
        log.warn('[lifecycle] SSH recovery after system resume failed:', error);
      });
    }, 2_000);
    systemResumeRecoveryTimer.unref?.();
  };

  const startRuntimeWarmup = (): void => {
    void (async () => {
      await desktopMcpReady;
      await orchestrator.ensureAppRuntime();
    })().catch((err) => {
      log.error(
        isOnboardingComplete()
          ? '[lifecycle] Runtime bootstrap failed:'
          : '[lifecycle] Runtime warmup during onboarding failed:',
        err,
      );
    });
  };

  // Single-instance lock — focus existing window if a second instance is launched
  const gotLock = singleInstanceLock ?? app.requestSingleInstanceLock();
  if (!gotLock) {
    runtimeActivityReader.dispose();
    unsubscribeTrayUser();
    app.quit();
    return {
      ensureMainWindow,
      setAuxiliaryWindowOpen: () => {},
      setTrayUnreadChats,
      openChatInDesktop: () => {},
    };
  }

  const showMainWindow = (): BrowserWindow => {
    const existing = getMainWindow() ?? ensureMainWindow();
    if (process.platform === 'darwin') void app.dock?.show();
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return existing;
  };

  const openRendererRoute = (route: string, reason: string): void => {
    const existing = getMainWindow();
    if (!existing) routeService.setNextInitialRoute(route);
    showMainWindow();
    if (existing) routeService.navigateTo(route, reason);
  };

  const openNewChat = (): void => {
    const workspaceId = store.get('lastActiveWorkspaceId');
    const route = workspaceId
      ? `/workspace/${encodeURIComponent(workspaceId)}/chat/new`
      : '/workspace';
    openRendererRoute(route, 'tray_new_chat');
  };

  const openChatInDesktop = (
    workspaceId: string,
    chatId: string,
    reason = 'ghost_continue',
  ): void => {
    openRendererRoute(
      chatRoute(workspaceId, chatId),
      reason,
    );
  };

  const openChat = (chat: TrayChatActivityItem): void => {
    if (!chat.workspaceId) {
      showMainWindow();
      return;
    }
    openChatInDesktop(chat.workspaceId, chat.chatId, 'tray_chat');
  };

  const reportWorkspaceOpenFailure = (requestedPath: string, error: unknown): void => {
    log.error(`[workspace-open] Failed to open ${requestedPath}:`, error);
    issueStore.add(normalizeIssue(error, {
      dedupeKey: `workspace-open:${requestedPath}`,
      source: 'desktop',
      title: 'Workspace failed to open',
      retryable: true,
      details: { folder: requestedPath },
      presentation: { surface: 'toast' },
    }));
  };

  const workspaceOpenController = new WorkspaceOpenController({
    resolveDirectory: resolveWorkspaceDirectory,
    showWindow: () => { showMainWindow(); },
    rememberFolder: (workspacePath) => rememberRecentFolder(store, workspacePath),
    getPendingPath: () => store.get('pendingOpenWorkspacePath'),
    setPendingPath: (workspacePath) => store.set('pendingOpenWorkspacePath', workspacePath),
    // `zod <folder>`, Finder and second-instance opens explicitly choose this folder.
    initializeWorkspace: (workspacePath) => orchestrator.initializeForWorkspace(workspacePath, false, null, { restoreArchived: true }),
    navigateToWorkspace: (workspaceId, source) => {
      openRendererRoute(
        `/workspace/${encodeURIComponent(workspaceId)}/chat/new`,
        `external_workspace:${source}`,
      );
    },
    reportFailure: reportWorkspaceOpenFailure,
    isShuttingDown: () => shutdownInProgress,
  });

  const launchArguments = (argv: string[]): string[] => {
    const args = [...argv];
    if (args[0] === process.execPath) args.shift();
    if (process.defaultApp && args[0] === process.argv[1]) args.shift();
    return args;
  };

  const enqueueWorkspaceOpenFromArguments = (
    argv: string[],
    workingDirectory: string,
    source: string,
  ): boolean => {
    const requestedPath = parseWorkspaceOpenRequest(
      launchArguments(argv),
      workingDirectory,
      workspaceUrlScheme,
    );
    if (!requestedPath) return false;
    workspaceOpenController.enqueue(requestedPath, source);
    return true;
  };

  app.on('second-instance', (_event, argv, workingDirectory) => {
    if (enqueueWorkspaceOpenFromArguments(argv, workingDirectory, 'second-instance')) return;
    if (!workspaceOpenController.isReady()) {
      void app.whenReady().then(showMainWindow);
    } else {
      showMainWindow();
    }
  });

  app.on('open-url', (event, url) => {
    const requestedPath = parseWorkspaceDeepLink(url, workspaceUrlScheme);
    if (!requestedPath) return;
    event.preventDefault();
    workspaceOpenController.enqueue(requestedPath, 'url');
  });

  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    workspaceOpenController.enqueue(filePath, 'file-manager');
  });

  for (const earlyEvent of initialWorkspaceOpenEvents) {
    if (earlyEvent.kind === 'file') {
      workspaceOpenController.enqueue(earlyEvent.value, 'file-manager');
      continue;
    }
    const requestedPath = parseWorkspaceDeepLink(earlyEvent.value, workspaceUrlScheme);
    if (requestedPath) workspaceOpenController.enqueue(requestedPath, 'url');
  }

  enqueueWorkspaceOpenFromArguments(process.argv, process.cwd(), 'initial-launch');

  // Explicit crash handlers (electron-unhandled covers most cases)
  process.on('uncaughtException', (err) => {
    log.error('[main] uncaughtException:', err);
    issueStore.add(normalizeIssue(err, {
      dedupeKey: 'desktop-process:uncaught-exception',
      source: 'desktop',
      severity: 'critical',
      title: 'Desktop process crashed',
      retryable: true,
      presentation: { surface: 'diagnostic' },
      actions: [
        { id: 'runtime.restart', label: 'Restart runtime' },
        { id: 'diagnostics.copy', label: 'Copy diagnostics' },
      ],
    }));
  });
  app.on('render-process-gone', (_event, webContents, details) => {
    log.error('[main] render-process-gone:', details, 'url=', webContents.getURL());
    issueStore.add(normalizeIssue(new Error(details.reason), {
      dedupeKey: `renderer-process:${webContents.id}:gone`,
      source: 'renderer',
      severity: details.reason === 'crashed' ? 'critical' : 'error',
      title: 'Interface process stopped',
      retryable: true,
      details: { ...details, url: webContents.getURL() },
      presentation: { surface: 'diagnostic' },
    }));
  });
  app.on('child-process-gone', (_event, details) => {
    log.error('[main] child-process-gone:', details);
    issueStore.add(normalizeIssue(new Error(details.reason), {
      dedupeKey: `child-process:${details.type}:gone`,
      source: details.type === 'Utility' ? 'desktop' : 'renderer',
      severity: details.reason === 'crashed' ? 'critical' : 'error',
      title: 'Desktop child process stopped',
      retryable: true,
      details: { ...details },
      presentation: { surface: 'diagnostic' },
    }));
  });

  app.whenReady().then(async () => {
    if (isBackgroundLaunch && process.platform === 'darwin') app.dock?.hide();
    if (!isBackgroundLaunch) runtimePowerPolicy.setWindowOpen(true);
    powerMonitor.on('shutdown', () => {
      completeQuitRequested = true;
    });
    powerMonitor.on('resume', () => {
      void orchestrator.handleSystemResume().catch((error) => {
        log.warn('[lifecycle] Auth verification after system resume failed:', error);
      });
    });
    powerMonitor.on('resume', scheduleSystemResumeRecovery);
    // Start PyApp materialization first. warmAppRuntimeAssets() coalesces this
    // with every later onboarding/runtime caller and retains terminal failure,
    // so no second automatic self-restore can race the same install directory.
    // ensureAppRuntime observes this same promise, so extraction failures pass
    // through normal setup classification and user-facing recovery state.
    void orchestrator.warmAppRuntimeAssets();
    desktopMcpReady = beforeRuntimeStart?.().catch((err) => {
      log.warn('[lifecycle] Desktop MCP startup failed:', err);
    });
    // Attach the failure boundary immediately, before updater setup or window
    // construction can yield, while leaving both prerequisites free to run in
    // parallel in the background.
    startRuntimeWarmup();

    runtimeActivityTimer = setInterval(() => {
      void syncRuntimeActivity();
    }, 5_000);
    runtimeActivityTimer.unref();
    void syncRuntimeActivity();
    powerMonitor.on('resume', () => {
      void orchestrator.recoverRuntimeAfterResume()
        .catch((error) => {
          log.warn('[lifecycle] Failed to recover runtime after system resume:', error);
        })
        .finally(() => syncRuntimeActivity());
    });

    // Deny sensitive permissions by default (camera, mic, geolocation, etc.).
    // Allowed:
    //   - `fullscreen`, so sandboxed renderer surfaces (MCP apps) can honor
    //     explicit user fullscreen gestures from inside an iframe;
    //   - `clipboard-sanitized-write`, so the message-bubble copy buttons work
    //     — Streamdown's code-block "copy" uses `navigator.clipboard.writeText`
    //     / `.write`, which Chromium gates on this permission. Without it the
    //     copy silently no-ops (only our own message copy survives, via its
    //     `document.execCommand` fallback).
    // Both the request and check handlers are set: clipboard writes are gated
    // through the synchronous permission *check* path, while prompts (camera,
    // etc.) come through the request path. Keeping both in sync preserves the
    const isAllowedPermission = (perm: string): boolean =>
      perm === 'fullscreen' || perm === 'clipboard-sanitized-write';
    session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(isAllowedPermission(perm)));
    session.defaultSession.setPermissionCheckHandler((_wc, perm) => isAllowedPermission(perm));

    // Serve workspace file bytes (images/pdf/video/audio) to the renderer.
    installZodFileProtocol(filesystemService);
    // Native attachment viewers connect straight to the local/tunneled runtime.
    installRuntimeAttachmentRequests(
      session.defaultSession,
      () => getMainWindow()?.webContents ?? null,
      (workspaceId) => orchestrator.getWorkspaceSession(workspaceId),
      process.env.ELECTRON_RENDERER_URL
        ?? pathToFileURL(join(app.getAppPath(), 'out', 'renderer', 'index.html')).href,
    );

    if (!app.isPackaged) {
      void (async () => {
        try {
          const { default: installExtension, REACT_DEVELOPER_TOOLS } = await import(
            'electron-devtools-installer'
          );
          await installExtension(REACT_DEVELOPER_TOOLS);
          log.info('React DevTools installed');
        } catch (err) {
          log.warn('Failed to install React DevTools:', err);
        }
      })();
    }

    // From the menu bar a macOS window may be closed or minimized: bring one
    // up, and hand it the command once its page can take it.
    const toWindow = (deliver: (win: BrowserWindow) => void) => {
      const win = ensureMainWindow();
      if (win.isMinimized()) win.restore();
      win.focus();
      if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => deliver(win));
      else deliver(win);
    };
    installWindowTheme(store);
    installAppMenu({
      openSettings: (section) => toWindow(() => orchestrator.postNavigate(settingsPath(section), 'menu')),
      runViewCommand: (command) => toWindow((win) => win.webContents.send(IPC.appMenuCommand, command)),
      checkForUpdates: async () => {
        try {
          await checkForDesktopUpdates('Update check failed', { userInitiated: true });
        } catch (err) {
          log.warn('Manual update check failed:', err);
        }
      },
    });

    // Auto-update IPC must be registered before the renderer window loads.
    // The runtime can report a version mismatch during startup, and the
    // blocking overlay immediately calls updater-check-now.
    try {
      await setupUpdater({
        getMainWindow,
        secretPayloadCache: createElectronStoreSecretPayloadCache(store),
        reportIssue: (error, title) => {
          issueStore.add(normalizeIssue(error, {
            dedupeKey: `update:${title}`,
            source: 'update',
            title,
            retryable: true,
          }));
        },
        onBeforeQuitAndInstall: async () => {
          let cleanupError: unknown = null;
          try {
            await onBeforeQuitAndInstall?.();
          } catch (error) {
            cleanupError = error;
          }
          await quitCleanup.run();
          try {
            await orchestrator.prepareForQuit();
          } catch (error) {
            cleanupError ??= error;
          }
          // autoUpdater.quitAndInstall() emits before-quit after this callback.
          // Do not intercept that event or turn an update replacement into a
          // normal app.quit().
          quitCleanup.markComplete();
          if (cleanupError) throw cleanupError;
        },
        onQuitAndInstallError: async () => {
          // The app remains alive when quitAndInstall throws. A later activation
          // may reopen SSH resources, so the next quit needs a fresh cleanup.
          quitCleanup.reset();
          shutdownInProgress = false;
          runtimePowerPolicy.setWindowOpen(Boolean(getMainWindow()));
          await syncRuntimeActivity();
          await onQuitAndInstallError?.();
        },
      });
    } catch (err) {
      log.warn('Updater setup failed:', err);
      issueStore.add(normalizeIssue(err, {
        dedupeKey: 'update:setup-failed',
        source: 'update',
        title: 'Updater setup failed',
        retryable: true,
      }));
    }

    await initializeAutostart();
    try {
      runtimeTray = new RuntimeTrayController({
        appName: app.name,
        autostart: autostartController,
        getRuntimeStatus: () => orchestrator.getRuntimeHostStatus(),
        getAuthenticatedUser: () => orchestrator.getTrayUserIdentity(),
        getStartAtLoginDesired: () => store.get('startAtLogin'),
        setStartAtLoginDesired: async (enabled) => {
          await autostartController.setEnabled(enabled);
          store.set('startAtLogin', enabled);
          store.set('startAtLoginInitialized', true);
          store.set('autostartRegisteredVersion', app.getVersion());
        },
        startRuntime: () => orchestrator.startRuntimeFromUser(),
        stopRuntime: () => orchestrator.stopRuntimeFromUser(),
        restartRuntime: () => orchestrator.restartRuntimeFromUser(),
        openApp: showMainWindow,
        newChat: openNewChat,
        openChat,
        quitCompletely: requestCompleteQuit,
        runtimeHome: runtimeHomePaths().home,
        logsDir: runtimeHomePaths().logDir,
      });
      runtimeTray.setActivitySummary(trayActivity.summary);
      await runtimeTray.start();
    } catch (error) {
      runtimeTray?.dispose();
      runtimeTray = null;
      log.warn('[lifecycle] System tray is unavailable; background host remains active:', error);
    }

    if (!isBackgroundLaunch || workspaceOpenController.hasPendingRequests()) ensureMainWindow();
    workspaceOpenController.setReady();

    app.on('activate', () => {
      if (process.platform === 'darwin') void app.dock?.show();
      if (!getMainWindow()) {
        ensureMainWindow();
      }
    });
  });

  function ensureMainWindow(): BrowserWindow {
    const existing = getMainWindow();
    if (existing && !existing.isDestroyed()) return existing;

    const startPostLoadServices = (window: BrowserWindow): void => {
      window.webContents.once('did-finish-load', () => {
        // Keep optional remote services outside both app readiness and
        // renderer loading. Their work starts on the next microtask and is
        // never awaited by Electron's startup lifecycle.
        queueMicrotask(() => onAppStarted?.());
      });
    };

    const win = createMainWindow(orchestrator, windowBackground(store));
    runtimePowerPolicy.setWindowOpen(true);
    setMainWindow(win);
    win.on('closed', () => {
      setMainWindow(null);
      // Hand the power lease from the closing window to active runtime work
      // without a gap where the OS could suspend between the two checks.
      void syncRuntimeActivity().finally(() => {
        // The app may have reopened while the bounded health probe was in
        // flight. Re-read ownership instead of letting the closed window drop
        // a newer window's lease.
        runtimePowerPolicy.setWindowOpen(Boolean(getMainWindow()));
      });
    });
    startPostLoadServices(win);
    loadMainWindow(win);
    return win;
  }

  app.on('before-quit', (event) => {
    if (quitCleanup.isComplete()) return;
    event.preventDefault();
    if (quitCleanup.hasStarted() || macQuitChoiceInFlight) return;
    if (
      process.platform === 'darwin'
      && !completeQuitRequested
    ) {
      macQuitChoiceInFlight = true;
      void showMacQuitChoice(runtimeTray !== null)
        .then((action) => {
          if (action === 'keep-running') keepRunningInBackground();
          if (action === 'quit') {
            completeQuitRequested = true;
            beginCompleteQuit();
          }
        })
        .catch((error) => {
          log.warn('[lifecycle] Failed to show macOS quit choice:', error);
        })
        .finally(() => {
          macQuitChoiceInFlight = false;
        });
      return;
    }
    beginCompleteQuit();
  });

  app.on('window-all-closed', () => {
    // The tray owns the background runtime host on every platform. Only an
    // explicit Quit action should stop the host and its local runtime.
  });

  app.on('will-quit', () => {
    runtimeActivityReader.dispose();
    unsubscribeTrayUser();
    runtimePowerPolicy.stop();
    if (runtimeActivityTimer) clearInterval(runtimeActivityTimer);
    runtimeActivityTimer = null;
    runtimeTray?.dispose();
    runtimeTray = null;
  });

  async function initializeAutostart(): Promise<void> {
    if (!app.isPackaged) return;
    const desired = store.get('startAtLogin');
    const initialized = store.get('startAtLoginInitialized');
    const registeredVersion = store.get('autostartRegisteredVersion');
    try {
      if (!initialized) {
        await autostartController.setEnabled(desired);
        store.set('startAtLoginInitialized', true);
        store.set('autostartRegisteredVersion', app.getVersion());
        return;
      }

      // Repair executable paths after an update or a moved AppImage only while the OS
      // still reports the startup item enabled. Never re-enable an item the
      // user disabled through system settings.
      if (desired) {
        await refreshAutostartRegistration(autostartController, registeredVersion !== app.getVersion());
        store.set('autostartRegisteredVersion', app.getVersion());
      }
    } catch (error) {
      log.warn('[lifecycle] Failed to configure login startup:', error);
    }
  }

  return {
    ensureMainWindow,
    setAuxiliaryWindowOpen: (open) => runtimePowerPolicy.setAuxiliaryWindowOpen(open),
    setTrayUnreadChats,
    openChatInDesktop,
  };
}
