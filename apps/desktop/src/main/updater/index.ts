/**
 * Desktop auto-update orchestration.
 *
 * Electron owns desktop updates. The runtime is not involved in discovering,
 * downloading, or applying desktop releases.
 */

import { app, BrowserWindow, ipcMain } from 'electron';
import log from 'electron-log/main.js';
import * as electronUpdater from 'electron-updater';
import { variant } from 'zod-runtime-bindings/node';
import { IPC } from '../../shared/channels.js';
import type { UpdaterSimulationState } from '../../shared/updater-types.js';
import type { SecretPayloadCache } from '../services/secret-service.js';
import { applyPackagedGitLabUpdateAuth, readPackagedUpdateConfig } from './auth.js';
import { applyUpdaterChannelPolicy } from './channel-policy.js';
import {
  UpdateCheckCoordinator,
  type UpdateCheckAttempt,
} from './check-coordinator.js';
import { resolveUpdaterSimulationEvent } from './simulator.js';
import { updaterLibraryLogger } from './updater-log.js';

type ElectronUpdaterModule = typeof electronUpdater & {
  default?: typeof electronUpdater;
};

const updaterModule =
  (electronUpdater as ElectronUpdaterModule).default ?? electronUpdater;
const { autoUpdater } = updaterModule;

type SetupDeps = {
  getMainWindow: () => BrowserWindow | null;
  reportIssue?: (error: unknown, title: string) => void;
  /** Called before quitAndInstall to gracefully shut down the runtime and supervisor. */
  onBeforeQuitAndInstall?: () => Promise<void>;
  /** Called if quitAndInstall throws after install shutdown suppression starts. */
  onQuitAndInstallError?: () => Promise<void> | void;
  secretPayloadCache?: SecretPayloadCache;
};

let configured = false;
let downloadedVersion: string | null = null;
let authApplied = false;
let authPromise: Promise<void> | null = null;
let availableVersion: string | null = null;
let downloadOnNextAvailable = false;
let downloadInProgress = false;
let downloadProgressPercent: number | null = null;
let downloadUserInitiated = false;
let setupDeps: SetupDeps | null = null;
const UPDATER_UNAVAILABLE_MESSAGE = 'Desktop updates are only available in packaged builds. Install the latest desktop app and restart.';
const UPDATE_AUTH_FAILURE_BACKOFF_MS = 5 * 60 * 1000;
const PERIODIC_UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const UPDATE_CHECK_TIMEOUT_MS = 75 * 1000;
const updateChecks = new UpdateCheckCoordinator(UPDATE_CHECK_TIMEOUT_MS);
let authFailureBackoffUntilMs = 0;
let periodicUpdateCheckTimer: ReturnType<typeof setInterval> | null = null;
type ElectronUpdateChannel = 'latest' | 'beta' | 'nightly';

type UpdaterCheckRequest = {
  userInitiated?: boolean;
  startPeriodic?: boolean;
};

function normalizeElectronUpdateChannel(value: unknown): ElectronUpdateChannel {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!raw || raw === 'stable' || raw === 'latest') return 'latest';
  if (raw === 'beta' || raw === 'nightly') return raw;
  return 'latest';
}

async function configuredElectronUpdateChannel(): Promise<ElectronUpdateChannel> {
  const packagedChannel = app.isPackaged ? (await readPackagedUpdateConfig())?.channel : undefined;
  return normalizeElectronUpdateChannel(
    packagedChannel ||
      process.env.ELECTRON_UPDATE_CHANNEL ||
      process.env.RELEASE_CHANNEL ||
      process.env.CHANNEL ||
      variant.electronUpdateChannel,
  );
}

/**
 * Call before `checkForDesktopUpdates()` when a version mismatch is detected.
 * All available updates auto-download; this marks the next download reason for
 * diagnostics.
 */
export function setAutoDownloadOnVersionMismatch(): void {
  downloadOnNextAvailable = true;
}

function ensurePeriodicUpdateChecksStarted(): void {
  if (periodicUpdateCheckTimer || !app.isPackaged) return;
  periodicUpdateCheckTimer = setInterval(() => {
    if (updateChecks.inProgress || downloadInProgress || downloadedVersion) return;
    void checkForDesktopUpdates('Periodic update check failed').catch(() => undefined);
  }, PERIODIC_UPDATE_CHECK_INTERVAL_MS);
}

function send(deps: SetupDeps, channel: string, payload: unknown): void {
  // Guard against the window being closed mid-update — auto-update events
  // can land after the user dismissed the window, and an unguarded
  // `webContents.send` on a destroyed BrowserWindow throws.
  const win = deps.getMainWindow();
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send(channel, payload);
}

function updaterSimulatorEnabled(): boolean {
  return !app.isPackaged && process.env.ZOD_DEV_UPDATER_SIMULATOR === '1';
}

function sendSimulatedUpdaterState(deps: SetupDeps, state: UpdaterSimulationState): void {
  const event = resolveUpdaterSimulationEvent(state);
  send(deps, event.channel, event.payload);
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function reportUpdaterError(error: unknown, title: string, userInitiated = false): void {
  const deps = setupDeps;
  if (!deps) return;
  if (!userInitiated) return;
  deps.reportIssue?.(error, title);
  send(deps, IPC.updaterError, { message: formatErrorMessage(error), userInitiated });
}

function finishFailedCheck(
  error: unknown,
  title: string,
  attempt: UpdateCheckAttempt,
): void {
  const deps = setupDeps;
  if (!deps) return;
  if (attempt.userInitiated) {
    reportUpdaterError(error, title, true);
    return;
  }
  // Background failures remain quiet, but must still leave `checking`.
  send(deps, IPC.updaterReset, {});
}

function finishCheckWithoutTerminalEvent(attempt: UpdateCheckAttempt): void {
  log.warn('[updater] check resolved without a terminal updater event', {
    userInitiated: attempt.userInitiated,
  });
  if (setupDeps) send(setupDeps, IPC.updaterReset, {});
}

function updateInstallingPayload(options: {
  version?: string | null;
  percent?: number | null;
  userInitiated?: boolean;
} = {}): { version: string; percent?: number; userInitiated: boolean } {
  if (typeof options.percent === 'number') {
    downloadProgressPercent = Math.max(0, Math.min(100, Math.round(options.percent)));
  }
  if (options.userInitiated === true) {
    downloadUserInitiated = true;
  }
  return {
    version: options.version ?? availableVersion ?? downloadedVersion ?? 'latest',
    ...(downloadProgressPercent == null ? {} : { percent: downloadProgressPercent }),
    userInitiated: downloadUserInitiated,
  };
}

function sendUpdateInstalling(
  deps: SetupDeps,
  options: { version?: string | null; percent?: number | null; userInitiated?: boolean } = {},
): void {
  send(deps, IPC.updaterInstalling, updateInstallingPayload(options));
}

function startUpdateDownload(
  deps: SetupDeps,
  options: { userInitiated: boolean; reason: string },
): void {
  if (downloadInProgress || downloadedVersion) return;
  downloadInProgress = true;
  downloadProgressPercent = 0;
  downloadUserInitiated = options.userInitiated;
  const targetVersion = availableVersion ?? downloadedVersion ?? 'latest';
  log.info('[updater] auto-downloading available update', {
    version: targetVersion,
    reason: options.reason,
    userInitiated: options.userInitiated,
  });
  sendUpdateInstalling(deps, {
    version: targetVersion,
    percent: 0,
    userInitiated: options.userInitiated,
  });
  void ensureUpdateAuth({ userInitiated: options.userInitiated })
    .then(() => autoUpdater.downloadUpdate())
    .catch((err) => {
      downloadInProgress = false;
      downloadProgressPercent = null;
      downloadUserInitiated = false;
      log.error('[updater] auto-download failed', err);
      reportUpdaterError(err, 'Update download failed', options.userInitiated);
    });
}

export async function setupUpdater(deps: SetupDeps): Promise<void> {
  setupDeps = deps;
  if (configured) return;
  configured = true;
  const simulatorEnabled = updaterSimulatorEnabled();

  if (simulatorEnabled) {
    ipcMain.handle(IPC.updaterSimulate, (_event, state: UpdaterSimulationState) => {
      const simulatedEvent = resolveUpdaterSimulationEvent(state);
      send(deps, simulatedEvent.channel, simulatedEvent.payload);
    });
    log.info('[updater] development simulator enabled');
  }

  ipcMain.handle(IPC.updaterCheckNow, async (_event, request?: UpdaterCheckRequest) => {
    const userInitiated = request?.userInitiated ?? true;
    if (simulatorEnabled) {
      if (userInitiated) {
        sendSimulatedUpdaterState(deps, { status: 'checking', userInitiated: true });
        sendSimulatedUpdaterState(deps, { status: 'not_available', userInitiated: true });
      }
      return;
    }
    await checkForDesktopUpdates(
      userInitiated ? 'Update check failed' : 'Initial update check failed',
      { userInitiated, startPeriodic: request?.startPeriodic === true },
    );
  });

  ipcMain.handle(IPC.updaterInstall, async (_event, payload: { version?: string; channel?: string }) => {
    if (!app.isPackaged) {
      if (simulatorEnabled) {
        sendSimulatedUpdaterState(deps, { status: 'idle' });
        return;
      }
      throw new Error(UPDATER_UNAVAILABLE_MESSAGE);
    }
    const targetVersion = payload.version ?? availableVersion ?? downloadedVersion ?? 'latest';
    if (!downloadedVersion) {
      sendUpdateInstalling(deps, { version: targetVersion, percent: 0, userInitiated: true });
      if (!downloadInProgress) {
        downloadInProgress = true;
        downloadProgressPercent = 0;
        downloadUserInitiated = true;
        try {
          await ensureUpdateAuth({ userInitiated: true });
          await autoUpdater.downloadUpdate();
        } catch (err) {
          downloadInProgress = false;
          downloadProgressPercent = null;
          downloadUserInitiated = false;
          throw err;
        }
      }
      return;
    }
    sendUpdateInstalling(deps, { version: targetVersion, percent: 100, userInitiated: true });
    // Gracefully shut down runtime and supervisor before quitting
    if (deps.onBeforeQuitAndInstall) {
      try {
        await deps.onBeforeQuitAndInstall();
      } catch (err) {
        log.warn('[updater] pre-quit cleanup failed (proceeding anyway)', err);
      }
    }
    try {
      autoUpdater.quitAndInstall(false, true);
    } catch (err) {
      await deps.onQuitAndInstallError?.();
      throw err;
    }
  });

  autoUpdater.logger = updaterLibraryLogger;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  const updateChannel = await configuredElectronUpdateChannel();
  applyUpdaterChannelPolicy(autoUpdater, updateChannel);

  log.info('[updater] setup', {
    channel: autoUpdater.channel,
    allowPrerelease: autoUpdater.allowPrerelease,
    allowDowngrade: autoUpdater.allowDowngrade,
    variant: variant.variant,
    version: app.getVersion(),
  });

  autoUpdater.on('checking-for-update', () => {
    log.info('[updater] checking for update');
    send(deps, IPC.updaterChecking, {
      userInitiated: updateChecks.currentUserInitiated,
    });
  });

  autoUpdater.on('update-available', (info) => {
    downloadedVersion = null;
    availableVersion = info.version;
    const userInitiated =
      updateChecks.finishTerminal()?.userInitiated ??
      updateChecks.currentUserInitiated;
    const downloadReason = downloadOnNextAvailable ? 'version-mismatch' : 'background-check';
    downloadOnNextAvailable = false;
    log.info('[updater] update available', { version: info.version });
    send(deps, IPC.updaterAvailable, {
      version: info.version,
      staged: false,
      userInitiated,
    });
    startUpdateDownload(deps, { userInitiated, reason: downloadReason });
  });

  autoUpdater.on('update-not-available', (info) => {
    downloadInProgress = false;
    downloadProgressPercent = null;
    downloadUserInitiated = false;
    const userInitiated =
      updateChecks.finishTerminal()?.userInitiated ??
      updateChecks.currentUserInitiated;
    log.info('[updater] update not available', { version: info.version });
    send(deps, IPC.updaterNotAvailable, {
      version: info.version,
      userInitiated,
    });
  });

  autoUpdater.on('download-progress', (progress) => {
    sendUpdateInstalling(deps, {
      version: availableVersion ?? downloadedVersion ?? 'latest',
      percent: progress.percent,
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    downloadInProgress = false;
    downloadProgressPercent = 100;
    downloadedVersion = info.version;
    log.info('[updater] update downloaded', { version: info.version });
    sendUpdateInstalling(deps, {
      version: info.version,
      percent: 100,
    });
  });

  autoUpdater.on('error', (error) => {
    const checkAttempt = updateChecks.finishTerminal();
    const wasDownloadUserInitiated = downloadUserInitiated;
    downloadInProgress = false;
    downloadProgressPercent = null;
    downloadUserInitiated = false;
    log.error('[updater] error', error);
    if (checkAttempt) {
      finishFailedCheck(error, 'Updater error', checkAttempt);
      return;
    }
    reportUpdaterError(error, 'Updater error', wasDownloadUserInitiated);
  });

  if (!app.isPackaged) {
    log.info('[updater] skip automatic checks outside packaged app');
    return;
  }

  log.info('[updater] automatic checks wait for sidebar activation');
}

export async function checkForDesktopUpdates(
  issueTitle = 'Update check failed',
  options: { userInitiated?: boolean; startPeriodic?: boolean } = {},
): Promise<void> {
  const userInitiated = options.userInitiated ?? false;
  if (!app.isPackaged) {
    log.info('[updater] skip check outside packaged app');
    const error = new Error(UPDATER_UNAVAILABLE_MESSAGE);
    reportUpdaterError(error, issueTitle, userInitiated);
    if (!userInitiated) return;
    throw error;
  }
  if (options.startPeriodic) ensurePeriodicUpdateChecksStarted();

  if (downloadInProgress || downloadedVersion) {
    log.info('[updater] check skipped; update already downloading or ready', {
      userInitiated,
      downloadedVersion,
    });
    if (userInitiated && setupDeps) {
      sendUpdateInstalling(setupDeps, {
        percent: downloadedVersion ? 100 : downloadProgressPercent ?? 0,
        userInitiated: true,
      });
    }
    return;
  }

  return updateChecks.run({
    userInitiated,
    execute: async () => {
      await ensureUpdateAuth({ userInitiated });
      await autoUpdater.checkForUpdates();
    },
    onFailure: (error, attempt) => {
      log.warn('[updater] check failed', error);
      finishFailedCheck(error, issueTitle, attempt);
    },
    onMissingTerminal: finishCheckWithoutTerminalEvent,
  });
}

async function ensureUpdateAuth(options: { userInitiated?: boolean } = {}): Promise<void> {
  if (authApplied || !app.isPackaged) return;
  const userInitiated = options.userInitiated === true;
  if (!userInitiated && authFailureBackoffUntilMs > Date.now()) {
    log.info('[updater] gitlab download auth skipped during failure backoff');
    return;
  }
  if (authPromise) return authPromise;
  authPromise = (async () => {
    const result = await applyPackagedGitLabUpdateAuth(autoUpdater, {
      secretPayloadCache: setupDeps?.secretPayloadCache,
    });
    authApplied = result.configured;
    if (result.configured) {
      authFailureBackoffUntilMs = 0;
      log.info('[updater] gitlab download auth configured', {
        headers: result.headerNames,
      });
    } else if (result.reason !== 'missing_config') {
      authFailureBackoffUntilMs = Date.now() + UPDATE_AUTH_FAILURE_BACKOFF_MS;
      log.info('[updater] gitlab download auth not configured', {
        reason: result.reason,
        error: result.errorMessage,
      });
    }
  })().finally(() => {
    if (!authApplied) authPromise = null;
  });
  return authPromise;
}
