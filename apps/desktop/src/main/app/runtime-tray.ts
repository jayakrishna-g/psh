import { app, Menu, nativeImage, nativeTheme, shell, Tray } from 'electron';
import type { MenuItemConstructorOptions, NativeImage } from 'electron';
import log from 'electron-log/main.js';
import { join } from 'node:path';
import type {
  AutostartStatus,
  RuntimeHostStatus,
  TrayActivitySummary,
  TrayChatActivityItem,
  TrayUserIdentity,
} from '../../shared/runtime-host-types.js';
import type { AutostartController } from './autostart.js';

export type RuntimeTrayDeps = {
  appName: string;
  autostart: AutostartController;
  getRuntimeStatus: () => Promise<RuntimeHostStatus>;
  getAuthenticatedUser: () => TrayUserIdentity | null;
  getStartAtLoginDesired: () => boolean;
  setStartAtLoginDesired: (enabled: boolean) => Promise<void>;
  startRuntime: () => Promise<void>;
  stopRuntime: () => Promise<void>;
  restartRuntime: () => Promise<void>;
  openApp: () => void;
  newChat: () => void;
  openChat: (chat: TrayChatActivityItem) => void;
  quitCompletely: () => void;
  runtimeHome: string;
  logsDir: string;
};

const REFRESH_INTERVAL_MS = 5_000;
const TRAY_ICON_SIZE_PX = process.platform === 'darwin' ? 16 : 24;

export class RuntimeTrayController {
  private tray: Tray | null = null;
  private menu: Menu | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private refreshing = false;
  private refreshAgain = false;
  private operationInFlight: 'start' | 'stop' | 'restart' | 'autostart' | null = null;
  private activity: TrayActivitySummary = {
    unread: [],
    running: [],
    waitingForInput: [],
  };
  private readonly handleNativeThemeUpdated = (): void => {
    if (this.tray && process.platform === 'darwin') {
      this.tray.setImage(createTrayIcon());
    }
  };

  constructor(private readonly deps: RuntimeTrayDeps) {}

  async start(): Promise<void> {
    if (this.tray) return;
    this.tray = new Tray(createTrayIcon());
    if (process.platform === 'darwin') nativeTheme.on('updated', this.handleNativeThemeUpdated);
    this.tray.setToolTip(`${this.deps.appName} Runtime`);
    this.setMenu(this.buildInitialMenu());
    if (process.platform === 'win32') {
      // Keep left-click useful without reproducing the macOS click/menu race.
      // A Windows context menu is shown explicitly on right-click.
      this.tray.on('click', () => this.deps.openApp());
      this.tray.on('right-click', () => {
        if (this.menu) this.tray?.popUpContextMenu(this.menu);
      });
    }
    void this.refresh();
    this.refreshTimer = setInterval(() => {
      void this.refresh();
    }, REFRESH_INTERVAL_MS);
    this.refreshTimer.unref();
  }

  async refresh(): Promise<void> {
    if (!this.tray) return;
    if (this.refreshing) {
      this.refreshAgain = true;
      return;
    }
    this.refreshing = true;
    try {
      do {
        this.refreshAgain = false;
        const [runtime, autostart] = await Promise.all([
          this.deps.getRuntimeStatus(),
          this.safeAutostartStatus(),
        ]);
        if (!this.tray) return;
        this.tray.setToolTip(activityTooltip(this.deps.appName, this.activity, runtime));
        this.setMenu(this.buildMenu(runtime, autostart));
      } while (this.refreshAgain && this.tray);
    } catch (error) {
      log.warn('[runtime-tray] Failed to refresh tray state:', error);
    } finally {
      this.refreshing = false;
    }
  }

  setActivitySummary(activity: TrayActivitySummary): void {
    const next = normalizeActivitySummary(activity);
    if (activitySummariesEqual(next, this.activity)) return;
    this.activity = next;
    void this.refresh();
  }

  dispose(): void {
    nativeTheme.removeListener('updated', this.handleNativeThemeUpdated);
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    this.tray?.destroy();
    this.tray = null;
    this.menu = null;
    this.refreshAgain = false;
    this.operationInFlight = null;
  }

  private setMenu(menu: Menu): void {
    this.menu = menu;
    if (process.platform !== 'win32') this.tray?.setContextMenu(menu);
  }

  private buildInitialMenu(): Menu {
    return Menu.buildFromTemplate([
      { label: 'New Chat', click: () => this.deps.newChat() },
      { label: `Open ${this.deps.appName}`, click: () => this.deps.openApp() },
      { type: 'separator' },
      { label: 'Checking runtime…', enabled: false },
      { type: 'separator' },
      { label: `Quit ${this.deps.appName} Completely`, click: () => this.deps.quitCompletely() },
    ]);
  }

  private buildMenu(
    runtime: RuntimeHostStatus,
    autostart: AutostartStatus,
  ): Menu {
    const isStopped = runtime.lifecycle === 'stopped';
    const isBusy = this.operationInFlight !== null
      || runtime.lifecycle === 'starting'
      || runtime.lifecycle === 'restarting';
    const startAtLoginDesired = this.deps.getStartAtLoginDesired();
    return Menu.buildFromTemplate([
      {
        label: 'New Chat',
        click: () => this.deps.newChat(),
      },
      {
        label: `Open ${this.deps.appName}`,
        click: () => this.deps.openApp(),
      },
      {
        type: 'separator',
      },
      ...this.buildUserSection(this.deps.getAuthenticatedUser()),
      { type: 'separator' },
      ...this.buildActivitySection('Unread', this.activity.unread),
      { type: 'separator' },
      ...this.buildActivitySection('Running', this.activity.running),
      { type: 'separator' },
      ...this.buildActivitySection('Waiting for input', this.activity.waitingForInput),
      { type: 'separator' },
      {
        label: `Start ${this.deps.appName} at Login`,
        type: 'checkbox',
        checked: startAtLoginDesired && autostart.enabled,
        sublabel: autostart.requiresApproval
          ? 'Approval required in system settings'
          : startAtLoginDesired && !autostart.enabled
            ? 'Configured in Cairnly, but disabled by the operating system'
            : undefined,
        enabled: autostart.supported && this.operationInFlight === null,
        click: () => {
          void this.setStartAtLogin(!(startAtLoginDesired && autostart.enabled));
        },
      },
      {
        label: 'Developer',
        submenu: [
          {
            label: `Runtime: ${runtimeLabel(runtime)}`,
            enabled: false,
          },
          ...(runtime.pid != null
            ? [{
                label: `PID ${runtime.pid}${runtime.port != null ? ` · Port ${runtime.port}` : ''}`,
                enabled: false,
              }]
            : []),
          { type: 'separator' as const },
          {
            label: 'Start Runtime',
            enabled: !isBusy && (isStopped || runtime.lifecycle === 'error'),
            click: () => void this.runAction('start'),
          },
          {
            label: 'Stop Runtime',
            // Stop is the escape hatch for a slow automatic/user start. When a
            // tray Start was launched from a stale stopped menu, the in-flight
            // action also makes Stop available before the next status poll.
            enabled: this.operationInFlight !== 'stop'
              && (!isStopped || this.operationInFlight === 'start' || this.operationInFlight === 'restart'),
            click: () => void this.runAction('stop'),
          },
          {
            label: 'Restart Runtime',
            enabled: !isStopped && !isBusy,
            click: () => void this.runAction('restart'),
          },
          { type: 'separator' as const },
          {
            label: 'Open Runtime Folder',
            click: () => void shell.openPath(this.deps.runtimeHome),
          },
          {
            label: 'Open Logs Folder',
            click: () => void shell.openPath(this.deps.logsDir),
          },
        ],
      },
      { type: 'separator' },
      {
        label: `Quit ${this.deps.appName} Completely`,
        click: () => this.deps.quitCompletely(),
      },
    ]);
  }

  private buildUserSection(user: TrayUserIdentity | null): MenuItemConstructorOptions[] {
    if (!user) return [{ label: 'Not signed in', enabled: false }];

    const name = cleanUserIdentityValue(user.name)
      ?? cleanUserIdentityValue(user.username)
      ?? cleanUserIdentityValue(user.email)
      ?? 'Cairnly user';
    const detail = [cleanUserIdentityValue(user.email), cleanUserIdentityValue(user.username)]
      .find((value) => value !== null && value !== name) ?? null;
    return [
      { label: `Signed in as ${truncateMenuLabel(name)}`, enabled: false },
      ...(detail ? [{ label: truncateMenuLabel(detail), enabled: false }] : []),
    ];
  }

  private buildActivitySection(
    label: string,
    chats: TrayChatActivityItem[],
  ): MenuItemConstructorOptions[] {
    return [
      { label, enabled: false },
      ...(chats.length > 0
        ? chats.map((chat) => ({
            label: displayChatTitle(chat),
            click: () => this.deps.openChat(chat),
          }))
        : [{ label: 'No chats', enabled: false }]),
    ];
  }

  private async runAction(action: 'start' | 'stop' | 'restart'): Promise<void> {
    if (this.operationInFlight && action !== 'stop') return;
    if (this.operationInFlight === 'stop') return;
    this.operationInFlight = action;
    void this.refresh();
    try {
      if (action === 'start') await this.deps.startRuntime();
      if (action === 'stop') await this.deps.stopRuntime();
      if (action === 'restart') await this.deps.restartRuntime();
    } catch (error) {
      log.warn(`[runtime-tray] ${action} failed:`, error);
    } finally {
      if (this.operationInFlight === action) this.operationInFlight = null;
      await this.refresh();
    }
  }

  private async setStartAtLogin(enabled: boolean): Promise<void> {
    if (this.operationInFlight) return;
    this.operationInFlight = 'autostart';
    void this.refresh();
    try {
      await this.deps.setStartAtLoginDesired(enabled);
    } catch (error) {
      log.warn('[runtime-tray] Failed to update login startup:', error);
    } finally {
      if (this.operationInFlight === 'autostart') this.operationInFlight = null;
      await this.refresh();
    }
  }

  private async safeAutostartStatus(): Promise<AutostartStatus> {
    try {
      return await this.deps.autostart.status();
    } catch (error) {
      return {
        supported: true,
        registered: false,
        enabled: false,
        requiresApproval: false,
        pathMismatch: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

function createTrayIcon(): NativeImage | string {
  const resourcesDir = join(app.getAppPath(), 'resources');
  if (process.platform === 'darwin') {
    const appearance = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    const monochromeIcon = nativeImage.createFromPath(join(resourcesDir, `tray-${appearance}.png`));
    if (!monochromeIcon.isEmpty()) {
      monochromeIcon.setTemplateImage(true);
      return monochromeIcon;
    }
  }

  const iconPath = join(resourcesDir, 'icon.png');
  const icon = nativeImage.createFromPath(iconPath);
  return icon.isEmpty()
    ? iconPath
    : icon.resize({
        width: TRAY_ICON_SIZE_PX,
        height: TRAY_ICON_SIZE_PX,
        quality: 'best',
      });
}

function runtimeLabel(status: RuntimeHostStatus): string {
  switch (status.lifecycle) {
    case 'running':
      return 'Running';
    case 'starting':
      return 'Starting…';
    case 'restarting':
      return status.restartAttempt > 0
        ? `Recovering (${status.restartAttempt})…`
        : 'Restarting…';
    case 'stopped':
      return 'Stopped';
    case 'error':
      return 'Needs attention';
  }
}

function normalizeActivitySummary(activity: TrayActivitySummary): TrayActivitySummary {
  return {
    unread: normalizeChatItems(activity.unread),
    running: normalizeChatItems(activity.running),
    waitingForInput: normalizeChatItems(activity.waitingForInput),
  };
}

function normalizeChatItems(items: TrayChatActivityItem[]): TrayChatActivityItem[] {
  return Array.isArray(items) ? items : [];
}

function activitySummariesEqual(
  left: TrayActivitySummary,
  right: TrayActivitySummary,
): boolean {
  return chatItemsEqual(left.unread, right.unread)
    && chatItemsEqual(left.running, right.running)
    && chatItemsEqual(left.waitingForInput, right.waitingForInput);
}

function chatItemsEqual(left: TrayChatActivityItem[], right: TrayChatActivityItem[]): boolean {
  return left.length === right.length && left.every((item, index) => {
    const other = right[index];
    return item.chatId === other?.chatId
      && item.workspaceId === other.workspaceId
      && item.title === other.title;
  });
}

function displayChatTitle(chat: TrayChatActivityItem): string {
  const title = chat.title?.trim() || 'Untitled chat';
  return title.length <= 72 ? title : `${title.slice(0, 69)}…`;
}

function cleanUserIdentityValue(value: string | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function truncateMenuLabel(value: string): string {
  return value.length <= 72 ? value : `${value.slice(0, 69)}…`;
}

function activityTooltip(
  appName: string,
  activity: TrayActivitySummary,
  runtime: RuntimeHostStatus,
): string {
  const parts = [
    activity.running.length > 0 ? `${activity.running.length} running` : null,
    activity.waitingForInput.length > 0 ? `${activity.waitingForInput.length} waiting` : null,
    activity.unread.length > 0 ? `${activity.unread.length} unread` : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0
    ? `${appName} — ${parts.join(' · ')}`
    : `${appName} Runtime — ${runtimeLabel(runtime)}`;
}
