import { app, BrowserWindow, Menu, screen, type MenuItemConstructorOptions, type WebContents } from 'electron';
import log from 'electron-log/main.js';
import { fetchRuntimeActivity } from 'cairnly-runtime-bindings/node';
import { join } from 'node:path';
import type Store from 'electron-store';
import type { DesktopStoreSchema } from '../config/store.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import { IPC } from '../../shared/channels.js';
import type { PetActivity, PetDisplayMode, PetMenuAction, PetMenuRequest, PetPanel, PetStreamActivity } from '../../shared/desktop-pet-types.js';
import { mergePetRuntimeActivity, mergePetStreamActivity } from '../../shared/pet-activity.js';
import type { RuntimeTaskActivity, RuntimeTaskObservation } from './runtime-task-activity.js';
import type { TrayChatActivityItem } from '../../shared/runtime-host-types.js';
import { restoreGhostModeWindowBounds } from '../../shared/ghost-mode-types.js';
import { keepWindowTransparent } from './window-theme.js';

const PET_WIDTH = 180;
const PET_HEIGHT = 176;
const PET_WINDOW_ARGUMENT = '--cairnly-window-kind=pet';
const SAVE_DELAY_MS = 150;
type Position = { x: number; y: number };

function isPositionOnDisplay(value: unknown, width = PET_WIDTH, height = PET_HEIGHT): value is Position {
  if (!value || typeof value !== 'object') return false;
  const point = value as Partial<Position>;
  if (!Number.isInteger(point.x) || !Number.isInteger(point.y)) return false;
  return screen.getAllDisplays().some(({ workArea }) =>
    point.x! >= workArea.x
    && point.y! >= workArea.y
    && point.x! + width <= workArea.x + workArea.width
    && point.y! + height <= workArea.y + workArea.height);
}

function defaultPosition(width = PET_WIDTH, height = PET_HEIGHT): Position {
  const area = screen.getAllDisplays()[0]?.workArea;
  return area
    ? { x: area.x + Math.max(0, area.width - width - 32), y: area.y + Math.max(0, area.height - height - 32) }
    : { x: 100, y: 100 };
}

export class DesktopPetWindowController {
  private win: BrowserWindow | null = null;
  private unsubscribeUser: (() => void) | null = null;
  private boundsSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private activity: PetActivity = { working: false, completedTurn: 0 };
  private desktopActivity: PetActivity = this.activity;
  // The main renderer that published desktopActivity. A main window opened
  // since then has not vouched for its running and waiting work.
  private desktopActivitySource: WebContents | null = null;
  private drag: { cursor: Position; window: Position; moves: number; cursorNow: Position; misplaced: boolean } | null = null;
  // The window's size as set here, in DIPs. On a scaled Windows display,
  // getBounds reports a size rounded up from pixels that depends on where the
  // window is; feeding it back (as setPosition does) grows the window.
  private windowSize = { width: PET_WIDTH, height: PET_HEIGHT };
  private streamActivity: PetStreamActivity | null = null;
  private runtimeActivity: RuntimeTaskActivity | null = null;
  private runtimeActivityKnown: boolean | undefined;
  private unreadChats: TrayChatActivityItem[] = [];
  // Read-only projection of renderer-owned cursors, not another durable store.
  private unreadCursorsKnown = false;
  private chatBlurred: () => void = () => {};
  private chatDismissed: () => void = () => {};
  private panel: PetPanel = null;
  private windowLoad: Promise<void> | null = null;
  private mascotEnabled = false;
  // Renderer preferences remain the durable owner; main only applies the policy.
  private displayMode: PetDisplayMode = 'always';
  private conversationSize = { width: 760, height: 500 };

  connectChat(onBlurred: () => void, onDismissed: () => void): void {
    this.chatBlurred = onBlurred;
    this.chatDismissed = onDismissed;
  }

  getWindow(): BrowserWindow | null {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  isConversationVisible(): boolean {
    return this.panel === 'conversation' && Boolean(this.getWindow()?.isVisible());
  }

  isPanelVisible(): boolean {
    return this.panel !== null && Boolean(this.getWindow()?.isVisible());
  }

  async ready(): Promise<BrowserWindow | null> {
    this.ensureWindow();
    const win = this.getWindow();
    await this.windowLoad;
    return win === this.getWindow() ? win : null;
  }

  getPanelFromRenderer(sender: WebContents): PetPanel {
    return this.isPetSender(sender) ? this.panel : null;
  }

  constructor(
    private readonly store: Store<DesktopStoreSchema>,
    private readonly orchestrator: Orchestrator,
    private readonly getMainWindow: () => BrowserWindow | null,
    private readonly openChat: (workspaceId: string, chatId: string) => void,
  ) {}

  start(): void {
    if (this.unsubscribeUser) return;
    this.disposed = false;
    this.unsubscribeUser = this.orchestrator.onAuthenticatedUserChanged(() => {
      this.activity = { working: false, completedTurn: 0, unreadCount: 0 };
      this.desktopActivity = this.activity;
      this.desktopActivitySource = null;
      this.streamActivity = null;
      this.runtimeActivity = null;
      this.runtimeActivityKnown = undefined;
      this.unreadChats = [];
      this.unreadCursorsKnown = false;
      this.closeWindow();
      this.ensureWindow();
    });
    this.ensureWindow();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeUser?.();
    this.unsubscribeUser = null;
    this.closeWindow();
  }

  private ensureWindow(): void {
    if (this.disposed || !this.orchestrator.getAuthenticatedUserId() || this.win) return;
    const saved = this.store.get('petWindowBounds');
    const position = isPositionOnDisplay(saved) ? saved : defaultPosition();
    const conversation = restoreGhostModeWindowBounds(this.store.get('ghostModeWindowBounds'), screen.getAllDisplays().map(({ workArea }) => workArea));
    this.conversationSize = conversation ? { width: conversation.width, height: conversation.height } : { width: 760, height: 500 };
    this.windowSize = { width: PET_WIDTH, height: PET_HEIGHT };
    const win = new BrowserWindow({
      ...position,
      width: PET_WIDTH,
      height: PET_HEIGHT,
      show: false,
      frame: false,
      // A borderless companion is a fullscreen auxiliary, never a primary.
      // Matches Ghost's macOS AppKit fullscreen-transition fix.
      fullscreenable: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      type: process.platform === 'darwin' ? 'panel' : undefined,
      hasShadow: false,
      roundedCorners: false,
      resizable: false,
      movable: true,
      acceptFirstMouse: true,
      webPreferences: {
        preload: join(app.getAppPath(), 'out', 'preload', 'index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        additionalArguments: [PET_WINDOW_ARGUMENT],
      },
    });
    this.win = win;
    keepWindowTransparent(win);
    this.orchestrator.addAuxiliaryWindow(win);
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    } else if (process.platform === 'linux') {
      win.setVisibleOnAllWorkspaces(true);
    }
    win.on('move', () => this.scheduleBoundsSave());
    win.on('resize', () => this.scheduleBoundsSave());
    win.on('blur', () => { if (this.isConversationVisible()) this.chatBlurred(); });
    win.on('close', (event) => {
      if (this.disposed) return;
      event.preventDefault();
      this.flushBoundsSave();
      if (this.panel === 'conversation') this.collapsePanel();
      else win.hide();
    });
    win.on('closed', () => {
      if (this.win === win) {
        this.chatDismissed();
        this.win = null;
        this.windowLoad = null;
        this.panel = null;
        this.drag = null;
        this.streamActivity = null;
        this.emitActivity();
      }
    });
    const load = process.env.ELECTRON_RENDERER_URL
      ? win.loadURL(process.env.ELECTRON_RENDERER_URL)
      : win.loadFile(join(app.getAppPath(), 'out', 'renderer', 'index.html'));
    this.windowLoad = load;
    void load.catch(() => {
      if (!win.isDestroyed()) win.destroy();
    });
  }

  private closeWindow(): void {
    this.flushBoundsSave();
    const win = this.win;
    this.win = null;
    this.windowLoad = null;
    this.panel = null;
    this.drag = null;
    this.mascotEnabled = false;
    this.displayMode = 'always';
    this.streamActivity = null;
    this.emitActivity();
    this.chatDismissed();
    if (win && !win.isDestroyed()) win.destroy();
  }

  private scheduleBoundsSave(): void {
    if (this.boundsSaveTimer) clearTimeout(this.boundsSaveTimer);
    this.boundsSaveTimer = setTimeout(() => this.flushBoundsSave(), SAVE_DELAY_MS);
    this.boundsSaveTimer.unref?.();
  }

  private flushBoundsSave(): void {
    if (this.boundsSaveTimer) clearTimeout(this.boundsSaveTimer);
    this.boundsSaveTimer = null;
    if (!this.win || this.win.isDestroyed()) return;
    const bounds = this.win.getBounds();
    if (this.panel === 'conversation') {
      const offset = this.mascotEnabled ? PET_HEIGHT : 0;
      const chat = restoreGhostModeWindowBounds({ ...bounds, y: bounds.y + offset, height: bounds.height - offset }, screen.getAllDisplays().map(({ workArea }) => workArea));
      if (chat) {
        this.store.set('ghostModeWindowBounds', chat);
        this.conversationSize = { width: chat.width, height: chat.height };
      }
      if (!this.mascotEnabled) return;
    }
    const x = Math.round(bounds.x + (bounds.width - PET_WIDTH) / 2), y = bounds.y;
    if (isPositionOnDisplay({ x, y })) this.store.set('petWindowBounds', { x, y });
  }

  private isPetSender(sender: WebContents): boolean {
    return Boolean(this.win && !this.win.isDestroyed()
      && this.win.webContents === sender && this.orchestrator.getAuthenticatedUserId());
  }

  async prepareChatFromRenderer<T>(sender: WebContents, prepare: () => Promise<T>): Promise<T | null> {
    if (!this.isPetSender(sender)) return null;
    const result = await prepare();
    return this.isPetSender(sender) ? result : null;
  }

  setPanelFromRenderer(sender: WebContents, panel: unknown): boolean {
    if (!this.isPetSender(sender) || (panel !== null && panel !== 'chat' && panel !== 'notifications' && panel !== 'catch-up' && panel !== 'app-shot')) return false;
    this.setPanel(panel);
    return true;
  }

  collapsePanel(): void { this.setPanel(null); }

  showConversation(): void {
    this.setPanel('conversation');
    const win = this.getWindow();
    win?.show();
    if (win) this.raiseWindowsPet(win);
    win?.focus();
  }

  /** Bring the existing panel forward without changing its draft or chat. */
  focusPanel(): boolean {
    const win = this.getWindow();
    if (!win || !this.panel || !win.isVisible()) return false;
    win.show();
    this.raiseWindowsPet(win);
    win.focus();
    return true;
  }

  resizeConversation(width: number, height: number): void {
    const win = this.getWindow();
    if (!win || this.panel !== 'conversation') return;
    const old = win.getBounds();
    const area = this.workArea(old);
    if (!area) return;
    const offset = this.mascotEnabled ? PET_HEIGHT : 0;
    width = Math.min(area.width, Math.max(640, Math.min(2400, Math.round(width))));
    height = Math.min(area.height, Math.max(400 + offset, Math.min(1600 + offset, Math.round(height))));
    this.windowSize = { width, height };
    win.setBounds({ width, height,
      x: Math.max(area.x, Math.min(old.x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(old.y, area.y + area.height - height)),
    });
    this.flushBoundsSave();
  }

  private workArea(bounds: { x: number; y: number; width: number }) {
    return screen.getAllDisplays().find(({ workArea: a }) =>
      bounds.x + bounds.width / 2 >= a.x && bounds.x + bounds.width / 2 < a.x + a.width
      && bounds.y >= a.y && bounds.y < a.y + a.height)?.workArea ?? screen.getAllDisplays()[0]?.workArea;
  }

  private setPanel(panel: PetPanel): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    if (panel === this.panel) {
      if (panel === null) this.applyCollapsedVisibility();
      return;
    }
    this.flushBoundsSave();
    const old = win.getBounds();
    const standalone = panel === 'conversation' && !this.mascotEnabled
      ? restoreGhostModeWindowBounds(this.store.get('ghostModeWindowBounds'), screen.getAllDisplays().map(({ workArea }) => workArea)) : null;
    const area = this.workArea(standalone ?? old);
    if (!area) return;
    const width = Math.min(area.width, panel === 'conversation' ? this.conversationSize.width : panel === 'chat' ? 520 : panel === 'notifications' ? 420 : panel === 'catch-up' ? 560 : panel === 'app-shot' ? 720 : PET_WIDTH);
    const height = Math.min(area.height, panel === 'conversation' ? this.conversationSize.height + (this.mascotEnabled ? PET_HEIGHT : 0) : panel === 'chat' ? 376 : panel === 'notifications' ? 520 : panel === 'catch-up' ? 760 : panel === 'app-shot' ? 640 : PET_HEIGHT);
    if (this.panel === 'conversation') this.chatDismissed();
    this.panel = panel;
    this.windowSize = { width, height };
    win.setBounds({ width, height,
      x: Math.round(Math.max(area.x, Math.min(standalone?.x ?? (old.x + (old.width - width) / 2), area.x + area.width - width))),
      y: Math.max(area.y, Math.min(standalone?.y ?? old.y, area.y + area.height - height)),
    });
    if (!panel) this.applyCollapsedVisibility();
    else if (panel && panel !== 'conversation') {
      if (win.isVisible()) this.raiseWindowsPet(win);
      win.focus();
    }
    win.webContents.send(IPC.desktopPetPanelChanged, panel);
    this.scheduleBoundsSave();
  }

  private applyCollapsedVisibility(): void {
    const win = this.getWindow();
    if (this.mascotEnabled && this.displayMode === 'always') {
      win?.showInactive();
      if (win) this.raiseWindowsPet(win);
    } else win?.hide();
  }

  private raiseWindowsPet(win: BrowserWindow): void {
    if (process.platform !== 'win32') return;
    // On Windows, floating inserts behind the taskbar, which can itself be
    // non-topmost during fullscreen. Replace that policy on every reveal.
    win.setAlwaysOnTop(true, 'pop-up-menu');
    win.moveTop();
  }

  openNotificationFromRenderer(sender: WebContents, request: unknown): boolean {
    if (!this.isPetSender(sender) || !request || typeof request !== 'object') return false;
    const { workspaceId, chatId } = request as { workspaceId?: unknown; chatId?: unknown };
    const rows = [...(this.activity.notifications?.waiting ?? []), ...(this.activity.notifications?.unread ?? [])];
    if (typeof workspaceId !== 'string' || !rows.some((row) => row.workspaceId === workspaceId && row.chatId === chatId)) return false;
    this.collapsePanel();
    this.openChat(workspaceId, chatId as string);
    return true;
  }

  setUnreadChats(chats: TrayChatActivityItem[]): void {
    if (!this.orchestrator.getAuthenticatedUserId()) return;
    this.unreadChats = [...new Map(chats.filter((chat) => typeof chat.chatId === 'string' && chat.chatId)
      .map(({ workspaceId, chatId, title }) => [`${workspaceId ?? ''}\0${chatId}`, { workspaceId, chatId, title }] as const)).values()];
    this.unreadCursorsKnown = true;
    this.emitActivity();
  }

  private workspaceLabel(workspaceId: string | null): string | null | undefined {
    if (!workspaceId) return undefined;
    const manager = this.orchestrator.getWorkspaceManager();
    const local = manager.getLocalWorkspaceById(workspaceId);
    return local?.isProjectless ? null
      : local?.label ?? manager.getRemoteWorkspaceById(workspaceId)?.label;
  }

  getActivityFromRenderer(sender: WebContents): PetActivity | null {
    return this.isPetSender(sender) ? this.activity : null;
  }

  observeRuntimeActivity(observation: RuntimeTaskObservation): boolean {
    if (!this.orchestrator.getAuthenticatedUserId()
      || observation.userId !== this.orchestrator.getAuthenticatedUserId()) return false;
    const labels = new Map<string, string | null | undefined>();
    const workspaceLabel = (workspaceId: string | null): string | null | undefined => {
      if (!workspaceId) return undefined;
      if (!labels.has(workspaceId)) {
        labels.set(workspaceId, this.workspaceLabel(workspaceId));
      }
      return labels.get(workspaceId);
    };
    this.runtimeActivity = observation.tasks ? {
      running: observation.tasks.running.map((row) => ({ ...row })),
      waitingForInput: observation.tasks.waitingForInput.map((row) => ({ ...row, workspaceLabel: workspaceLabel(row.workspaceId) })),
    } : null;
    this.runtimeActivityKnown = observation.tasks !== null;
    this.emitActivity();
    return true;
  }

  publishStreamActivityFromRenderer(sender: WebContents, value: unknown,
    invocation: { userId: string; workspaceId: string; invocationId: string } | null): boolean {
    if (!this.isPetSender(sender)) return false;
    if (value === null) {
      this.streamActivity = null;
      this.emitActivity();
      return true;
    }
    // The native Ghost session supplies the scope; the renderer cannot select
    // another user's workspace or become the global Desktop publisher.
    if (!invocation || invocation.userId !== this.orchestrator.getAuthenticatedUserId()
      || !value || typeof value !== 'object') return false;
    const local = value as Partial<PetStreamActivity>;
    if (local.invocationId !== invocation.invocationId
      || !validWorkingChatKeys(local.observedChatKeys) || !validWorkingChatKeys(local.workingChatKeys)
      || !validChats(local.waiting)) return false;
    const observed = new Set(local.observedChatKeys);
    if (local.observedChatKeys.some((key) => key.split('\u001f')[0] !== invocation.workspaceId)
      || local.workingChatKeys.some((key) => !observed.has(key))
      || local.waiting.some((row) => row.workspaceId !== invocation.workspaceId
        || !observed.has(`${row.workspaceId}\u001f${row.chatId}`)
        || (row.workspaceLabel !== undefined && row.workspaceLabel !== null
          && (typeof row.workspaceLabel !== 'string' || row.workspaceLabel.length > 2000))
        || (row.detail !== undefined && (typeof row.detail !== 'string' || row.detail.length > 2000))
        || (row.reason !== undefined && !['approval', 'input', 'plan'].includes(row.reason)))) return false;
    this.streamActivity = {
      invocationId: invocation.invocationId,
      observedChatKeys: [...observed], workingChatKeys: [...new Set(local.workingChatKeys)],
      waiting: local.waiting.map(({ workspaceId, chatId, title, workspaceLabel, reason, detail }) =>
        ({ workspaceId, chatId, title, workspaceLabel, reason, detail })),
    };
    this.emitActivity();
    return true;
  }

  private emitActivity(): void {
    // Once the main renderer that published is gone, even if another main
    // window has opened since, only Runtime and Pet's own live streams can
    // vouch for running/waiting work. Retain actual unread completions.
    const main = this.getMainWindow()?.webContents;
    const vouched = main !== undefined && (this.desktopActivitySource === null || this.desktopActivitySource === main);
    let desktop = vouched ? this.desktopActivity : {
      ...this.desktopActivity, working: false, workingChatKeys: [], observedChatKeys: [],
      ...(this.desktopActivity.notifications ? { notifications: { unread: this.desktopActivity.notifications.unread, waiting: [] } } : {}),
    };
    if (this.unreadCursorsKnown) {
      desktop = { ...desktop, notifications: {
        unread: this.unreadChats.map((row) => ({ ...row, reason: 'completed', workspaceLabel: this.workspaceLabel(row.workspaceId) })),
        waiting: desktop.notifications?.waiting ?? [],
      } };
    }
    const base = this.runtimeActivity ? mergePetRuntimeActivity(desktop, this.runtimeActivity) : desktop;
    const merged = mergePetStreamActivity({ ...base,
      ...(this.runtimeActivityKnown !== undefined ? { activityKnown: this.runtimeActivityKnown } : {}),
    }, this.streamActivity);
    if (merged.notifications) {
      // Match sidebar priority: a task needing input or still running is not
      // also listed as a previously completed unread response.
      const busy = new Set([...merged.workingChatKeys ?? [],
        ...merged.notifications.waiting.map((row) => `${row.workspaceId}\u001f${row.chatId}`)]);
      const notifications = { ...merged.notifications,
        unread: merged.notifications.unread.filter((row) => !busy.has(`${row.workspaceId}\u001f${row.chatId}`)) };
      this.activity = { ...merged, notifications, unreadCount: notifications.unread.length + notifications.waiting.length };
    } else this.activity = merged;
    this.getWindow()?.webContents.send(IPC.desktopPetActivityChanged, this.activity);
  }

  publishActivityFromRenderer(sender: WebContents, value: unknown): boolean {
    if (this.getMainWindow()?.webContents !== sender || !this.orchestrator.getAuthenticatedUserId()
      || !value || typeof value !== 'object') return false;
    const activity = value as Partial<PetActivity>;
    if (typeof activity.working !== 'boolean' || !Number.isSafeInteger(activity.completedTurn)
      || activity.completedTurn! < 0) return false;
    if (activity.notifications !== undefined && (!validChats(activity.notifications?.unread) || !validChats(activity.notifications?.waiting))) return false;
    if (activity.workingChatKeys !== undefined && (!validWorkingChatKeys(activity.workingChatKeys)
      || activity.working !== (activity.workingChatKeys.length > 0))) return false;
    if (activity.observedChatKeys !== undefined && !validWorkingChatKeys(activity.observedChatKeys)) return false;
    this.desktopActivitySource = sender;
    this.desktopActivity = { working: activity.working, completedTurn: activity.completedTurn!,
      unreadCount: activity.notifications ? activity.notifications.unread.length + activity.notifications.waiting.length : this.unreadChats.length,
      ...(activity.workingChatKeys !== undefined ? { workingChatKeys: [...new Set(activity.workingChatKeys)] } : {}),
      ...(activity.observedChatKeys !== undefined ? { observedChatKeys: [...new Set(activity.observedChatKeys)] } : {}),
      ...(activity.notifications ? { notifications: activity.notifications } : {}),
    };
    this.emitActivity();
    return true;
  }

  setVisibleFromRenderer(sender: WebContents, enabled: unknown, displayMode: unknown = 'always'): boolean {
    if (!this.isPetSender(sender) || typeof enabled !== 'boolean'
      || (displayMode !== 'always' && displayMode !== 'shortcut')) return false;
    if (this.mascotEnabled === enabled && this.displayMode === displayMode
      && (enabled || this.panel === 'conversation' || this.panel === null)) {
      if (this.panel === null) this.applyCollapsedVisibility();
      return true;
    }
    this.displayMode = displayMode;
    if (this.panel === 'conversation') {
      this.flushBoundsSave();
      const bounds = this.win!.getBounds();
      const chatY = bounds.y + (this.mascotEnabled ? PET_HEIGHT : 0);
      this.mascotEnabled = enabled;
      const area = this.workArea(bounds);
      if (area) {
        const height = Math.min(area.height, this.conversationSize.height + (enabled ? PET_HEIGHT : 0));
        this.windowSize = { width: this.windowSize.width, height };
        this.win!.setBounds({ ...bounds, ...this.windowSize, y: Math.max(area.y, Math.min(chatY - (enabled ? PET_HEIGHT : 0), area.y + area.height - height)) });
      }
      return true;
    }
    this.mascotEnabled = enabled;
    if (!enabled) this.collapsePanel();
    else if (this.panel === null) this.applyCollapsedVisibility();
    return true;
  }

  /**
   * The renderer reports drag phases; the window follows the OS cursor from
   * where the drag began. Page coordinates are not used: under Windows display
   * scaling and across monitors they need not match window coordinates.
   */
  dragFromRenderer(sender: WebContents, phase: unknown): boolean {
    const win = this.win;
    if (!this.isPetSender(sender) || !win || win.isDestroyed()) return false;
    if (phase === 'start') {
      const { x, y } = win.getBounds();
      const cursor = screen.getCursorScreenPoint();
      this.drag = { cursor, window: { x, y }, moves: 0, cursorNow: cursor, misplaced: false };
      return true;
    }
    const drag = this.drag;
    if (!drag || (phase !== 'move' && phase !== 'end' && phase !== 'cancel')) return false;
    if (phase === 'move') {
      const cursor = screen.getCursorScreenPoint();
      const placed = this.placeOnDisplay({ x: drag.window.x + cursor.x - drag.cursor.x, y: drag.window.y + cursor.y - drag.cursor.y }, cursor);
      drag.moves += 1;
      drag.cursorNow = cursor;
      const { x, y } = win.getBounds();
      if (!drag.misplaced && (x !== placed.x || y !== placed.y)) {
        drag.misplaced = true;
        log.warn(`[desktop-pet] drag placed the window at ${x},${y}, not ${placed.x},${placed.y}`);
      }
      return true;
    }
    this.drag = null;
    if (phase === 'cancel') win.setBounds({ ...drag.window, ...this.windowSize });
    // One line per press, so a drag that fails on a platform we cannot test
    // directly shows whether the moves arrived and where the window went.
    const { x, y } = win.getBounds();
    const display = screen.getDisplayNearestPoint(drag.cursor);
    log.info(`[desktop-pet] drag ${phase} after ${drag.moves} moves: cursor ${drag.cursor.x},${drag.cursor.y} -> `
      + `${drag.cursorNow.x},${drag.cursorNow.y}, window ${drag.window.x},${drag.window.y} -> ${x},${y} `
      + `(display scale ${display.scaleFactor})`);
    if (drag.moves > 0 || phase === 'cancel') this.flushBoundsSave();
    return true;
  }

  /** Keyboard steps, from where the window is, kept on its display. */
  moveByFromRenderer(sender: WebContents, value: unknown): boolean {
    const win = this.win;
    if (!this.isPetSender(sender) || !win || win.isDestroyed() || !value || typeof value !== 'object') return false;
    const step = value as Partial<Position>;
    if (typeof step.x !== 'number' || typeof step.y !== 'number'
      || !Number.isFinite(step.x) || !Number.isFinite(step.y)) return false;
    const { x, y, width, height } = win.getBounds();
    this.placeOnDisplay({ x: x + step.x, y: y + step.y }, { x: x + width / 2, y: y + height / 2 });
    return true;
  }

  /** Moves the window to `target`, inside the work area of the display nearest `anchor`. */
  private placeOnDisplay(target: Position, anchor: Position): Position {
    const win = this.win!;
    const { width, height } = this.windowSize;
    const area = screen.getDisplayNearestPoint({ x: Math.round(anchor.x), y: Math.round(anchor.y) }).workArea;
    const position = {
      x: Math.round(Math.max(area.x, Math.min(target.x, area.x + area.width - width))),
      y: Math.round(Math.max(area.y, Math.min(target.y, area.y + area.height - height))),
    };
    win.setBounds({ ...position, width, height });
    this.scheduleBoundsSave();
    return position;
  }

  resetPositionFromRenderer(sender: WebContents): boolean {
    if (!this.orchestrator.getAuthenticatedUserId()
      || (!this.isPetSender(sender) && this.getMainWindow()?.webContents !== sender)
      || !this.win || this.win.isDestroyed()) return false;
    const position = defaultPosition(this.windowSize.width, this.windowSize.height);
    this.win.setBounds({ ...position, ...this.windowSize });
    this.flushBoundsSave();
    return true;
  }

  async showMenuFromRenderer(sender: WebContents, value: unknown): Promise<PetMenuAction | null> {
    if (!this.isPetSender(sender) || !value || typeof value !== 'object') return null;
    const request = value as Partial<PetMenuRequest>;
    const labels = request.labels;
    const keys = ['unread', 'running', 'waiting', 'empty', 'unavailable', 'untitled', 'openGhost', 'reset', 'hide'] as const;
    if (!labels || !keys.every((key) => typeof labels[key] === 'string' && labels[key].length <= 100)) return null;
    // Reuse the authenticated runtime activity API, independent of whether the
    // main renderer is open. Refresh on demand; no new polling loop or cache.
    const urls = this.orchestrator.getRuntimeActivityUrls();
    const snapshots = await Promise.all(urls.map((url) => fetchRuntimeActivity(url)));
    if (!this.isPetSender(sender)) return null;
    const currentUrls = this.orchestrator.getRuntimeActivityUrls();
    const endpointsUnchanged = urls.length === currentUrls.length && urls.every((url) => currentUrls.includes(url));
    const running = activityChats(snapshots.map((snapshot) => snapshot?.running_chats));
    const waiting = activityChats(snapshots.map((snapshot) => snapshot?.waiting_for_input_chats));
    const known = urls.length > 0 && endpointsUnchanged && running !== null && waiting !== null;
    return new Promise<PetMenuAction | null>((resolve) => {
      let settled = false;
      const finish = (action: PetMenuAction | null) => {
        if (settled) return;
        settled = true;
        resolve(this.isPetSender(sender) ? action : null);
      };
      const section = (label: string, chats: TrayChatActivityItem[]): MenuItemConstructorOptions[] => [
        { label: `${label}: ${chats.length}`, enabled: false },
        ...(chats.length ? chats.map((chat) => ({
          label: menuTitle(chat.title?.trim() || labels.untitled),
          enabled: Boolean(chat.workspaceId),
          click: () => {
            if (!settled && this.isPetSender(sender) && chat.workspaceId) {
              this.openChat(chat.workspaceId, chat.chatId);
            }
            finish(null);
          },
        })) : [{ label: labels.empty, enabled: false }]),
      ];
      const menu = Menu.buildFromTemplate([
        { label: labels.openGhost, click: () => finish('openGhost') },
        { type: 'separator' },
        ...section(labels.unread, this.unreadChats),
        { type: 'separator' },
        ...(known ? [
          ...section(labels.running, running),
          { type: 'separator' as const },
          ...section(labels.waiting, waiting),
        ] : [{ label: labels.unavailable, enabled: false }]),
        { type: 'separator' },
        { label: labels.reset, click: () => finish('reset') },
        { label: labels.hide, click: () => finish('hide') },
      ]);
      menu.popup({ window: this.win!, callback: () => finish(null) });
    });
  }
}

function validWorkingChatKeys(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 500 && value.every((key) => {
    if (typeof key !== 'string' || key.length > 1025) return false;
    const parts = key.split('\u001f');
    return parts.length === 2 && parts.every((part) => part.trim().length > 0 && part.length <= 512);
  });
}

function validChats(value: unknown): value is TrayChatActivityItem[] {
  return Array.isArray(value) && value.length <= 500 && value.every((row) => row
    && typeof row.chatId === 'string' && row.chatId.length > 0 && row.chatId.length <= 512
    && typeof row.workspaceId === 'string' && row.workspaceId.length > 0 && row.workspaceId.length <= 512
    && (row.title === null || (typeof row.title === 'string' && row.title.length <= 2000)));
}

function activityChats(groups: unknown[]): TrayChatActivityItem[] | null {
  const chats = new Map<string, TrayChatActivityItem>();
  for (const group of groups) {
    if (!Array.isArray(group)) return null;
    for (const row of group) {
      if (!row || typeof row.chat_id !== 'string' || !row.chat_id.trim()) return null;
      const workspaceId = typeof row.workspace_id === 'string' ? row.workspace_id : null;
      chats.set(`${workspaceId ?? ''}\0${row.chat_id}`, {
        chatId: row.chat_id, workspaceId,
        title: typeof row.title === 'string' ? row.title : null,
      });
    }
  }
  return [...chats.values()];
}

function menuTitle(value: string): string {
  const title = value.replace(/\s+/g, ' ');
  const shortened = title.length > 72 ? `${title.slice(0, 69)}…` : title;
  // Electron treats ampersands as mnemonic markers on Windows/Linux.
  return shortened.replace(/&/g, '&&');
}
