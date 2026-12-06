// Install desktop networking before any shared client starts making requests.
import './net/desktop-fetch.js';
import './config/infra-env.js';
import { app, type BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import fixPath from 'fix-path';
import log from 'electron-log/main.js';
import unhandled from 'electron-unhandled';
import contextMenu from 'electron-context-menu';
import Store from 'electron-store';
import { variant } from 'cairnly-runtime-bindings/node';
import { configureAppIdentity } from './app/identity.js';
import { configureDesktopLogging, launchDetails } from './app/logging.js';
import { startNewLaunchLog } from './app/log-files.js';
import { claimSingleInstance } from './app/single-instance.js';
import { createAutostartController } from './app/autostart.js';
import { GhostModeController } from './app/ghost-mode.js';
import { DesktopPetWindowController } from './app/desktop-pet-window.js';
import { setupAppLifecycle } from './app/lifecycle.js';
import { registerCairnlyFileScheme } from './app/protocol.js';
import { captureEarlyWorkspaceOpenEvents } from './app/workspace-open-capture.js';
import { workspaceProtocolScheme } from './app/workspace-open.js';
import type { DesktopStoreSchema } from './config/store.js';
import { ChatBrowserService } from './services/browser/index.js';
import { BrowserViewManager } from './services/browser/BrowserViewManager.js';
import { BrowserLibraryService } from './services/browser/BrowserLibraryService.js';
import { BrowserImportService } from './services/browser/BrowserImportService.js';
import { ArtifactRenderService } from './services/artifact-render/index.js';
import {
  DesktopMcpAttachedRuntimePublisher,
  DesktopMcpProcessHost,
  DesktopMcpToolRouter,
} from './services/desktop-mcp/index.js';
import { IPC } from '../shared/channels.js';
import { DEFAULT_EXPERIMENTAL_FEATURES } from '../shared/experimental-features.js';
import {
  DEFAULT_GHOST_MODE_SHORTCUT,
  type GhostModeWindowBounds,
} from '../shared/ghost-mode-types.js';
import { registerAllIpc } from './ipc/index.js';
import { FilesystemService } from './services/filesystem.js';
import { createDesktopAppShotService } from './services/app-shot/index.js';
import { createGitServices } from './services/git.js';
import { OnboardingService } from './services/onboarding/index.js';
import { RouteService } from './services/route/index.js';
import { buildActionHandlers } from './issues/action-handlers.js';
import { runtimeHomePaths } from './runtime/runtime-paths.js';
import {
  RendererSurfaceController,
  RendererSurfaceObserver,
  SurfaceDisplayService,
} from './services/surface-display/index.js';

import { installIpcSafeHandler } from './issues/ipc-safe-handler.js';
import { registerIssueIpcBridge } from './issues/issue-ipc-bridge.js';
import { normalizeIssue } from './issues/issue-normalizer.js';
import { IssueStore } from './issues/issue-store.js';
import { SSH_HOST_CONNECT_ATTEMPTS } from './ssh/host-connection.js';
import { ensureControlPathDir } from './ssh/controlmaster.js';
import { SSHService } from './ssh/service.js';
import { refreshWebClientAuthCookie } from './ipc/auth-bridge.js';
import { SpaceManager } from './spaces/space-manager.js';
import { sshTunnelManager } from './ssh/tunnel-manager.js';
import { Orchestrator } from './workspaces/orchestrator.js';

// ── Infrastructure: fix $PATH, logging, error handling ──────────────────────

const earlyWorkspaceOpenCapture = captureEarlyWorkspaceOpenEvents(
  workspaceProtocolScheme(variant.appId),
);
const appIdentity = await configureAppIdentity();
// The lock is per user-data folder, which the identity just set.
const singleInstance = claimSingleInstance();

const desktopLogDir = join(runtimeHomePaths().logDir, 'desktop');
await Promise.all([
  mkdir(desktopLogDir, { recursive: true }),
  ensureControlPathDir(),
]);
// Every launch starts its own main.log; the previous one becomes main.<started>.log.
if (singleInstance.primary) await startNewLaunchLog(desktopLogDir);
const desktopLogging = configureDesktopLogging({ logDir: desktopLogDir, isPackaged: app.isPackaged });

// Fix $PATH for GUI-launched apps on macOS (node-pty needs access to zsh, ssh, etc.)
fixPath();

if (singleInstance.primary) {
  log.info('[main] configured app identity:', appIdentity);
  log.info('[main] launch', launchDetails({
    version: app.getVersion(),
    variant: variant.variant,
    isPackaged: app.isPackaged,
    logLevel: desktopLogging.level,
  }));
} else {
  // This launch only hands its arguments to the running app and quits. It
  // writes into that app's log, so it must not look like a launch there.
  log.info('[main] another launch handed over to the running app', { pid: process.pid });
  log.transports.file.level = false;
}

const workspaceUrlScheme = workspaceProtocolScheme(variant.appId);
const protocolRegistered = process.defaultApp && process.argv[1]
  ? app.setAsDefaultProtocolClient(workspaceUrlScheme, process.execPath, [resolve(process.argv[1])])
  : app.setAsDefaultProtocolClient(workspaceUrlScheme);
if (!protocolRegistered) {
  log.warn(`[main] Failed to register ${workspaceUrlScheme}:// workspace links`);
}

// Global error safety net. Native modal alerts block Electron's main event loop,
// including SSH relay traffic, so report crashes without opening one.
unhandled({ showDialog: false, logger: log.error });

// Dev-only stall detector: the main process's Node event loop shares the
// Electron browser-process UI thread, so any synchronous block here delays
// input delivery to every renderer (seen as multi-second keyboard "input
// delay" while the renderer profiles idle). Logs whenever the loop stalls.
if (!app.isPackaged) {
  const TICK_MS = 250;
  let lastTick = Date.now();
  setInterval(() => {
    const now = Date.now();
    const stall = now - lastTick - TICK_MS;
    lastTick = now;
    if (stall > 100) {
      log.warn(`[main] event loop blocked ~${stall}ms — input to all windows was frozen for this long`);
    }
  }, TICK_MS).unref();
}

// Right-click context menus (copy, paste, select all, inspect element in dev)
contextMenu({ showSaveImageAs: true, showInspectElement: !app.isPackaged });

// Privileged scheme registration must run before `app` is ready. The handler
// itself is installed after ready, inside the lifecycle whenReady block.
registerCairnlyFileScheme();

// ── Services ────────────────────────────────────────────────────────────────

const store = new Store<DesktopStoreSchema>({
  defaults: {
    windowBounds: undefined as { x: number; y: number; width: number; height: number } | undefined,
    recentFolders: [] as string[],
    currentFolder: null as string | null,
    pendingOpenWorkspacePath: null as string | null,
    lastActiveWorkspaceId: null as string | null,
    lastActiveSpaceId: 'space_local',
    authenticatedUserId: null as string | null,
    clientProfileId: randomUUID(),
    onboarding: null,
    onboardingCompletedVersion: null,
    onboardingInstallFingerprint: null,
    onboardingInstallReplacementExpectedAt: null,
    pendingAppLifecycleNotification: null,
    startAtLogin: true,
    startAtLoginInitialized: false,
    autostartRegisteredVersion: null,
    ghostModeShortcut: DEFAULT_GHOST_MODE_SHORTCUT,
    ghostModeWindowBounds: undefined as GhostModeWindowBounds | undefined,
    petWindowBounds: undefined as { x: number; y: number } | undefined,
    trayUnreadChats: [] as DesktopStoreSchema['trayUnreadChats'],
    trayUnreadOwner: null as string | null,
    chatIds: {} as Record<string, string>,
    workspaces: [] as DesktopStoreSchema['workspaces'],
    removedWorkspaces: [] as DesktopStoreSchema['removedWorkspaces'],
    remoteWorkspaces: [] as DesktopStoreSchema['remoteWorkspaces'],
    spaces: [] as DesktopStoreSchema['spaces'],
    experimentalFeatures: { ...DEFAULT_EXPERIMENTAL_FEATURES },
    publicSecretsCache: null,
    browserCookieImport: null,
    browserLibrary: null,
  },
});
const autostartController = createAutostartController({
  appId: appIdentity.appId,
  appName: appIdentity.appName,
});
const isBackgroundLaunch = app.isPackaged && (
  process.argv.includes('--background')
  || (
    process.platform === 'darwin'
    && app.getLoginItemSettings({ type: 'mainAppService' }).wasOpenedAtLogin
  )
);

// One-shot cleanup: prior versions stored a per-user GitLab PAT under
// `integrations.gitlabPat`. That layer is gone; the local runtime now carries a
// bundled AIF fallback PAT plus explicit env/dotenv overrides. Drop any orphan
// electron-store value so it doesn't sit around in user data forever.
// `store.delete` with an unknown key is a no-op on fresh installs.
store.delete('integrations' as never);

let mainWindow: BrowserWindow | null = null;
let onMainWindowCleared: (() => void) | null = null;
const getWindow = (): BrowserWindow | null => mainWindow;
const setMainWindow = (win: BrowserWindow | null): void => {
  if (win === null) onMainWindowCleared?.();
  mainWindow = win;
};
const rendererSurfaceController = new RendererSurfaceController(getWindow);
const rendererSurfaceObserver = new RendererSurfaceObserver();
const surfaceDisplayService = new SurfaceDisplayService(
  rendererSurfaceController,
  rendererSurfaceObserver,
);

const issueStore = new IssueStore();
installIpcSafeHandler(issueStore);
// The action-handler registry is built lazily after the orchestrator + onboarding
// service exist. Pass a getter so the IPC bridge can resolve the registry on each
// invocation without coupling to construction order.
let actionHandlersResolver: ReturnType<typeof buildActionHandlers> | null = null;
registerIssueIpcBridge(issueStore, getWindow, () => {
  if (!actionHandlersResolver) {
    throw new Error('Action handlers requested before initialization');
  }
  return actionHandlersResolver;
});
process.on('unhandledRejection', (error) => {
  issueStore.add(normalizeIssue(error, {
    dedupeKey: 'desktop-process:unhandled-rejection',
    source: 'desktop',
    severity: 'critical',
    title: 'Desktop process error',
    retryable: true,
    presentation: { surface: 'diagnostic' },
    actions: [
      { id: 'runtime.restart', label: 'Restart runtime' },
      { id: 'diagnostics.copy', label: 'Copy diagnostics' },
    ],
  }));
});

const orchestrator = new Orchestrator(store, issueStore);
const appShotService = createDesktopAppShotService();
let setGhostWindowOpen = (_open: boolean): void => {};
const desktopPetWindowController = new DesktopPetWindowController(
  store, orchestrator, getWindow,
  (workspaceId, chatId) => appLifecycle.openChatInDesktop(workspaceId, chatId, 'pet_agent'),
);
const ghostModeController = new GhostModeController(
  store,
  orchestrator,
  (open) => setGhostWindowOpen(open),
  desktopPetWindowController,
);
void app.whenReady().then(() => {
  desktopPetWindowController.start();
  const settings = ghostModeController.start();
  if (!settings.registered) {
    log.warn(`[ghost-mode] Global shortcut unavailable: ${settings.error ?? settings.accelerator}`);
  }
});
app.on('will-quit', () => {
  ghostModeController.dispose();
  desktopPetWindowController.dispose();
});
const sshService = new SSHService(
  store,
  sshTunnelManager,
  orchestrator.getWorkspaceManager(),
  {
    getSessionToken: () => orchestrator.getSessionToken(),
    connectionLogDirectory: join(desktopLogDir, 'ssh-connections'),
  },
);
const browserLibrary = new BrowserLibraryService(
  {
    load: () => store.get('browserLibrary'),
    save: (data) => store.set('browserLibrary', data),
  },
  (data) => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.browserLibraryChanged, data);
  },
  (error) => log.warn('[chat-browser] history could not be saved', { error: String(error) }),
);
const spaceManager = new SpaceManager(store, sshService, orchestrator);
const chatBrowserService = new ChatBrowserService(surfaceDisplayService, {
  createNativeViews: (record, forget, openTab) =>
    new BrowserViewManager(getWindow, record, forget, openTab, browserLibrary),
});
const browserImporter = new BrowserImportService(browserLibrary);
app.on('will-quit', () => browserLibrary.dispose());
onMainWindowCleared = () => chatBrowserService.destroyAll();
// A native browser view outlives its dock panel unless something explicitly
// destroys it, so a single missed teardown strands a WebContentsView painting
// over the app. The renderer already reports each mini-dock's live panels;
// reconcile against that so a stranded view is cleaned up on the next snapshot
// no matter which path dropped it.
rendererSurfaceObserver.onEvent((event) => {
  if (event.type !== 'dockSnapshot') return;
  const observedAt = event.observedAt ?? Date.now();
  if (event.dock.kind === 'root') {
    // Outer dock panels are the panes, so anything keyed to a pane that is no
    // longer listed has outlived it.
    chatBrowserService.reconcilePanes(
      new Set(event.dock.panels.map((panel) => panel.id)),
      observedAt,
    );
    return;
  }
  if (event.dock.kind !== 'mini') return;
  const { paneId, workspaceId, chatId } = event.dock;
  if (!paneId || !workspaceId || !chatId) return;
  chatBrowserService.reconcilePane(
    paneId,
    new Set(event.dock.panels.map((panel) => panel.id)),
    observedAt,
    { workspaceId, chatId },
  );
});
const desktopMcpHost = new DesktopMcpProcessHost(
  new DesktopMcpToolRouter({ browsers: chatBrowserService, artifacts: new ArtifactRenderService() }),
);
const desktopMcpAttachedRuntimePublisher = new DesktopMcpAttachedRuntimePublisher();
const gitService = createGitServices(
  orchestrator.getWorkspaceManager(),
  (workspaceId) => orchestrator.getWorkspaceSession(workspaceId),
);
const filesystemService = new FilesystemService(
  orchestrator.getWorkspaceManager(),
  sshService,
  (workspaceId) => orchestrator.getWorkspaceSession(workspaceId),
);
const onboardingService = new OnboardingService({
  store,
  sshService,
  orchestrator,
});
const routeService = new RouteService({
  store,
  isOnboardingComplete: () => onboardingService.isVersionComplete(),
});
routeService.attachOrchestrator(orchestrator);

// Build the action-handler registry now that all dependencies exist.
// `getDiagnostics` is currently a thin wrapper around `getDebugInfo`; Part 7
// will extend it with per-service health from the runtime's `/api/diagnostics`.
actionHandlersResolver = buildActionHandlers({
  orchestrator,
  onboardingService,
  store,
  issueStore,
  getDiagnostics: async () => orchestrator.getDebugInfo(),
});

orchestrator.setRemoteConnectionResetter(() => sshService.resetConnectionsForAuthScope());
orchestrator.setSessionTokenRefreshedListener(async () => {
  await Promise.all([
    sshService.restageSessionToken(),
    refreshWebClientAuthCookie(orchestrator),
  ]);
});
orchestrator.setRemoteWorkspaceActivator(id => sshService.activateConnectedWorkspace(id));

// Surface remote-runtime provisioning phases ("Installing runtime server…")
// in the renderer while an SSH workspace connects.
sshService.on('bootstrap-progress', (progress) => {
  getWindow()?.webContents.send(IPC.sshBootstrapProgress, progress);
});

sshService.on('host-state-changed', (state) => {
  // Tear down/rebind the affected renderer socket before publishing the new
  // workspace URL map. This ordering matters when a generation changes but a
  // local port happens to be reused.
  getWindow()?.webContents.send(IPC.sshHostStateChanged, state);
  void orchestrator
    .handleRemoteHostStateChanged(state)
    .catch((error) => {
      log.error(`[ssh] Failed to publish host state for ${state.hostId}:`, error);
    })
    .finally(() => {
      // Publish the Space only after the orchestrator has rebound every
      // workspace runtime URL for this host generation.
      spaceManager.publishChanged();
    });
  const stateLog = `[ssh] host=${state.label} state=${state.status} attempt=${state.attempts}/${SSH_HOST_CONNECT_ATTEMPTS}`;
  const unreachableDedupeKey = `${state.hostId}:unreachable`;
  const runtimeFailureDedupeKey = `${state.hostId}:runtime-failed`;
  if (state.status === 'unreachable') {
    log.warn(`${stateLog} error=${state.error ?? 'unknown'}`);
    if (state.notifyUser) issueStore.add({
      dedupeKey: unreachableDedupeKey,
      source: 'network',
      severity: 'warning',
      title: `${state.label} is unreachable`,
      message: 'Could not reach the remote machine. Check its connection and SSH configuration.',
      retryable: true,
      details: {
        hostId: state.hostId,
        attempts: state.attempts,
      },
      presentation: { surface: 'space', hostId: state.hostId },
      actions: [{ id: 'issue.dismiss', label: 'Dismiss' }],
    });
  } else if (state.status === 'runtime_failed') {
    log.error(
      `${stateLog} code=${state.failure?.code ?? 'unknown'}`
        + ` phase=${state.failure?.phase ?? 'unknown'}`,
    );
    if (state.notifyUser) issueStore.add({
      dedupeKey: runtimeFailureDedupeKey,
      source: 'runtime',
      severity: 'error',
      title: `${state.label} remote runtime could not start`,
      message: state.failure?.message ?? 'The remote runtime could not start.',
      retryable: state.failure?.retryable ?? true,
      requestId: state.failure?.requestId,
      details: {
        hostId: state.hostId,
        attempts: state.attempts,
        code: state.failure?.code,
        phase: state.failure?.phase,
      },
      presentation: { surface: 'space', hostId: state.hostId },
      actions: [
        { id: 'diagnostics.copy', label: 'Copy diagnostics' },
        { id: 'issue.dismiss', label: 'Dismiss' },
      ],
    });
  } else {
    log.info(stateLog);
    if (state.status === 'connected') {
      issueStore.dismissMatching((issue) => (
        issue.dedupeKey === unreachableDedupeKey
        || issue.dedupeKey === runtimeFailureDedupeKey
      ));
    }
  }
});

spaceManager.on('changed', (snapshot) => {
  orchestrator.broadcastSpaces(snapshot);
});

sshService.on('workspace-activation-failed', ({ workspaceId, hostId, error }) => {
  log.warn(`[ssh] Workspace ${workspaceId} could not be registered on host ${hostId}: ${error}`);
});

sshService.on('workspace-disconnected', ({ workspaceId, error }) => {
  void orchestrator
    .handleRemoteWorkspaceDisconnected(workspaceId, error)
    .catch((disconnectError) => {
      log.error(`[remoteWorkspaceDisconnected] Failed for ${workspaceId}:`, disconnectError);
      issueStore.add(normalizeIssue(disconnectError, {
        dedupeKey: `remote-workspace:${workspaceId}:disconnect-failed`,
        source: 'ipc',
        title: 'Remote workspace disconnect failed',
        retryable: true,
        details: { workspaceId, originalError: error },
      }));
    });
});

// ── Wiring ──────────────────────────────────────────────────────────────────

const appLifecycle = setupAppLifecycle({
  orchestrator,
  issueStore,
  store,
  filesystemService,
  setMainWindow,
  getMainWindow: getWindow,
  isOnboardingComplete: () => onboardingService.isVersionComplete(),
  routeService,
  autostartController,
  isBackgroundLaunch,
  onRuntimeActivity: (observation) => { desktopPetWindowController.observeRuntimeActivity(observation); },
  initialWorkspaceOpenEvents: earlyWorkspaceOpenCapture.stop(),
  singleInstanceLock: singleInstance.primary,
  beforeRuntimeStart: async () => {
    // Await the MCP host so the runtime is spawned with its URL/token in the
    // environment. The attached-runtime publisher only matters in dev-attach
    // mode and can retry on its own interval, so don't block runtime warmup on
    // its initial (up to several seconds of) retries.
    const connection = await desktopMcpHost.ensureStarted();
    void desktopMcpAttachedRuntimePublisher.start(connection).catch((err) => {
      log.warn('[desktop-mcp] attached runtime publish failed:', err);
    });
  },
  onAppStarted: () => {
    sshService.initializeConnectionRegistry();
  },
  onSystemResume: () => sshService.recoverConnectionsAfterSystemResume(),
  onBeforeQuit: async () => {
    browserLibrary.flush();
    // Lifecycle calls this only after a committed quit/update. A cancelled
    // macOS quit must retain Runtime generation and the live Desktop MCP host.
    orchestrator.cancelRuntimeStartup();
    desktopMcpAttachedRuntimePublisher.stop();
    desktopMcpHost.stop();
    // Cancel Ghost capture/chat work before Runtime shutdown begins so an
    // auxiliary renderer cannot race the coordinated quit path.
    ghostModeController.dispose();
    desktopPetWindowController.dispose();
    await sshService.shutdownConnections();
  },
  onBeforeQuitAndInstall: async () => {
    orchestrator.beginUpdateInstallShutdown();
    onboardingService.markInstallReplacementExpected();
  },
  onQuitAndInstallError: async () => {
    try {
      await orchestrator.endUpdateInstallShutdown();
    } finally {
      // The coordinated updater path disposes Ghost Mode before handing off to
      // electron-updater. If that handoff fails, restore the global shortcut
      // and account listener along with the runtime lifecycle.
      ghostModeController.start();
      desktopPetWindowController.start();
    }
  },
});
// The lifecycle now handles second launches; deliver any that came during startup.
singleInstance.replayEarlySecondInstances();
setGhostWindowOpen = appLifecycle.setAuxiliaryWindowOpen;

registerAllIpc({
  orchestrator,
  sshService,
  spaceManager,
  chatBrowserService,
  browserLibrary,
  browserImporter,
  gitService,
  filesystemService,
  onboardingService,
  routeService,
  issueStore,
  store,
  getWindow,
  ensureWindow: appLifecycle.ensureMainWindow,
  autostartController,
  setTrayUnreadChats: (chats) => {
    appLifecycle.setTrayUnreadChats(chats);
    desktopPetWindowController.setUnreadChats(chats);
  },
  appShotService,
  ghostModeController,
  desktopPetWindowController,
  openChatInDesktop: appLifecycle.openChatInDesktop,
});
