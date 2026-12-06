const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const test = require('node:test');

const windows = [];
const logs = [];
const menus = [];
const activityResponses = new Map();
const activityRequests = [];
class FakeWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
    this.visible = false;
    this.alwaysOnTop = options.alwaysOnTop;
    this.topmostRequests = [];
    this.raises = 0;
    this.focuses = 0;
    this.destroyed = false;
    this.webContents = new EventEmitter();
    this.webContents.isDestroyed = () => this.destroyed;
    this.messages = [];
    this.webContents.send = (channel, value) => this.messages.push({ channel, value });
    windows.push(this);
  }
  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  showInactive() { this.visible = true; }
  show() { this.visible = true; }
  hide() { this.visible = false; }
  destroy() { this.destroyed = true; this.visible = false; this.emit('closed'); }
  loadURL(url) { this.url = url; return Promise.resolve(); }
  loadFile(file) { this.file = file; return Promise.resolve(); }
  getBounds() { return { ...this.bounds }; }
  setPosition(x, y) { this.bounds.x = x; this.bounds.y = y; this.emit('move'); }
  setBounds(bounds) { Object.assign(this.bounds, bounds); this.emit('move'); }
  focus() { this.focuses++; }
  isAlwaysOnTop() { return this.alwaysOnTop; }
  setAlwaysOnTop(value, level) {
    this.alwaysOnTop = value;
    this.topmostRequests.push({ value, level });
  }
  moveTop() { this.raises++; }
  setVisibleOnAllWorkspaces() {}
  // Electron reports a transparent background without its alpha.
  getBackgroundColor() { return this.background ?? '#000000'; }
  setBackgroundColor(color) { this.background = color; }
  static getAllWindows() { return windows; }
}
const themeListeners = new Map();

const displays = [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }];
// The OS cursor main reads during a drag.
let cursor = { x: 0, y: 0 };
const gap = (point, area) => Math.hypot(
  Math.max(area.x - point.x, 0, point.x - (area.x + area.width)),
  Math.max(area.y - point.y, 0, point.y - (area.y + area.height)));
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'cairnly-runtime-bindings/node') return {
    fetchRuntimeActivity: async (url) => {
      activityRequests.push(url);
      return await activityResponses.get(url);
    },
  };
  if (request === 'electron-log/main.js') return {
    info: (line) => logs.push(['info', line]), warn: (line) => logs.push(['warn', line]),
  };
  if (request === 'electron') return {
    app: { getAppPath: () => '/test/cairnly' },
    BrowserWindow: FakeWindow,
    ipcMain: { on: (channel, listener) => themeListeners.set(channel, listener) },
    nativeTheme: { themeSource: 'system' },
    screen: {
      getAllDisplays: () => displays,
      getCursorScreenPoint: () => ({ ...cursor }),
      getDisplayNearestPoint: (point) => displays.reduce((best, display) =>
        gap(point, display.workArea) < gap(point, best.workArea) ? display : best),
    },
    Menu: { buildFromTemplate: (items) => {
      const menu = { items, popup(options) { this.options = options; } };
      menus.push(menu);
      return menu;
    } },
  };
  return originalLoad.call(this, request, parent, isMain);
};
require('tsx/cjs');
const { DesktopPetWindowController } = require('../src/main/app/desktop-pet-window.ts');
const { installWindowTheme } = require('../src/main/app/window-theme.ts');
const { IPC } = require('../src/shared/channels.ts');
Module._load = originalLoad;

function fixture(t, savedBounds) {
  windows.length = 0;
  menus.length = 0;
  activityResponses.clear();
  activityRequests.length = 0;
  const runtimeUrls = ['http://local-runtime'];
  activityResponses.set(runtimeUrls[0], {
    active: false, turns: 0, background_tasks: 0, waiting_for_input: 0,
    running_chats: [], waiting_for_input_chats: [],
  });
  const openedChats = [];
  const workspaceRecords = new Map();
  let userId = null;
  let mainOpen = true;
  const listeners = new Set();
  const values = new Map([['petWindowBounds', savedBounds]]);
  const controller = new DesktopPetWindowController(
    { get: (key) => values.get(key), set: (key, value) => values.set(key, value) },
    {
      getAuthenticatedUserId: () => userId,
      onAuthenticatedUserChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
      addAuxiliaryWindow() {},
      getRuntimeActivityUrls: () => runtimeUrls,
      getWorkspaceManager: () => ({
        getLocalWorkspaceById: (id) => workspaceRecords.get(id)?.kind === 'local' ? workspaceRecords.get(id) : null,
        getRemoteWorkspaceById: (id) => workspaceRecords.get(id)?.kind === 'ssh' ? workspaceRecords.get(id) : null,
      }),
    },
    () => mainOpen ? mainWindow : null,
    (workspaceId, chatId) => openedChats.push({ workspaceId, chatId }),
  );
  let mainWindow = { webContents: {} };
  controller.start();
  t.after(() => controller.dispose());
  return {
    controller,
    get mainWindow() { return mainWindow; },
    values,
    runtimeUrls,
    openedChats,
    workspaceRecords,
    closeMain() { mainOpen = false; },
    // A main window opened from the tray is a new renderer.
    reopenMain() { mainWindow = { webContents: {} }; mainOpen = true; },
    setUser(next) { userId = next; for (const listener of listeners) listener(); },
  };
}

test('a theme change leaves the Pet window transparent', (t) => {
  const f = fixture(t, { x: 500, y: 100 });
  f.setUser('user-a');
  const pet = windows[0];
  installWindowTheme({ get: () => undefined, set() {} });
  themeListeners.get(IPC.windowTheme)({}, { source: 'dark', background: '#0b0b0c' });
  assert.equal(pet.background, undefined);
});

test('Catch up is a standalone bounded pet panel, with the collapsed anchor preserved', (t) => {
  const f = fixture(t, { x: 500, y: 100 });
  f.setUser('user-a');
  const win = windows[0];
  f.controller.setVisibleFromRenderer(win.webContents, true);
  assert.equal(f.controller.setPanelFromRenderer({}, 'catch-up'), false);
  assert.equal(f.controller.setPanelFromRenderer(win.webContents, 'catch-up'), true);
  assert.equal(win.getBounds().width, 560);
  assert.equal(win.getBounds().height, 760);
  assert.equal(windows.length, 1, 'does not open the full chat window');
  f.controller.collapsePanel();
  assert.equal(win.getBounds().x, 500);
  assert.equal(win.getBounds().y, 100);
});

test('pet is a hidden auxiliary window until its authenticated renderer enables it', (t) => {
  const f = fixture(t);
  assert.equal(windows.length, 0);
  f.setUser('user-a');
  const win = windows[0];
  assert.equal(win.options.transparent, true);
  assert.equal(win.options.alwaysOnTop, true);
  assert.equal(win.options.frame, false);
  // Borderless auxiliary panels must never become native fullscreen primaries.
  assert.equal(win.options.fullscreenable, false);
  assert.equal(win.options.acceptFirstMouse, true, 'clicking over another app must reach the renderer on the first click');
  assert.equal(win.options.type, process.platform === 'darwin' ? 'panel' : undefined);
  assert.equal(win.options.hasShadow, false);
  assert.equal(win.options.movable, true);
  assert.equal(win.isVisible(), false);
  assert.equal(f.controller.setVisibleFromRenderer(win.webContents, true), true);
  assert.equal(win.isVisible(), true);
  win.emit('blur');
  assert.equal(win.isVisible(), true, 'a desktop companion remains visible without focus');
  assert.equal(f.controller.setVisibleFromRenderer(win.webContents, false), true);
  assert.equal(win.isVisible(), false);
  assert.equal(f.controller.setVisibleFromRenderer({}, true), false);
  assert.equal(win.isVisible(), false);
});

test('Windows Pet restores topmost z-order on explicit chat opening without focusing the idle mascot', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const f = fixture(t);
    f.setUser('user-a');
    const win = windows[0];
    f.controller.setVisibleFromRenderer(win.webContents, true);
    assert.equal(win.focuses, 0, 'an idle companion must not steal focus');
    assert.equal(win.raises, 1, 'showing the idle companion places it above normal windows');
    win.alwaysOnTop = false;
    const previousRaises = win.raises;
    f.controller.showConversation();
    assert.equal(win.isVisible(), true);
    assert.equal(win.isAlwaysOnTop(), true);
    assert.equal(win.raises, previousRaises + 1, 'explicit opening must raise above other topmost windows');
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

test('Windows Pet restores topmost z-order when opening a compact panel', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const f = fixture(t);
    f.setUser('user-a');
    const win = windows[0];
    f.controller.setVisibleFromRenderer(win.webContents, true);
    win.alwaysOnTop = false;
    const previousRaises = win.raises;
    f.controller.setPanelFromRenderer(win.webContents, 'notifications');
    assert.equal(win.isAlwaysOnTop(), true);
    assert.equal(win.raises, previousRaises + 1);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

test('Windows idle reveal resets taskbar-relative placement even when Electron already reports topmost', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const f = fixture(t);
    f.setUser('user-a');
    const win = windows[0];
    assert.equal(win.isAlwaysOnTop(), true);
    f.controller.setVisibleFromRenderer(win.webContents, true);
    // Electron's floating placement can demote Pet behind a non-topmost
    // fullscreen taskbar. Reveal must replace that policy, not just moveTop.
    assert.deepEqual(win.topmostRequests.at(-1), { value: true, level: 'pop-up-menu' });
    assert.equal(win.raises, 1);
    assert.equal(win.focuses, 0, 'resetting z-order must not activate the idle mascot');
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
});

for (const reveal of ['conversation', 'notifications', 'app-shot']) {
  test(`Windows ${reveal} reveal restores native topmost placement without inserting behind the taskbar`, (t) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const f = fixture(t);
      f.setUser('user-a');
      const win = windows[0];
      f.controller.setVisibleFromRenderer(win.webContents, true);
      win.alwaysOnTop = false;
      const previousRaises = win.raises;
      if (reveal === 'conversation') f.controller.showConversation();
      else f.controller.setPanelFromRenderer(win.webContents, reveal);
      assert.deepEqual(win.topmostRequests.at(-1), { value: true, level: 'pop-up-menu' });
      assert.equal(win.isVisible(), true);
      assert.equal(win.isAlwaysOnTop(), true);
      assert.equal(win.raises, previousRaises + 1);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
}

test('display-mode changes update collapsed visibility without losing the native position', (t) => {
  const f = fixture(t, { x: 500, y: 100 });
  f.setUser('user-a');
  const win = windows[0];
  f.controller.setVisibleFromRenderer(win.webContents, true, 'always');
  assert.equal(win.isVisible(), true);
  f.controller.setVisibleFromRenderer(win.webContents, true, 'shortcut');
  assert.equal(win.isVisible(), false);
  f.controller.setVisibleFromRenderer(win.webContents, true, 'always');
  assert.equal(win.isVisible(), true);
  assert.deepEqual(win.getBounds(), { x: 500, y: 100, width: 180, height: 176 });
});

test('repeated always-show preference restores a hidden idle companion', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const win = windows[0];
  f.controller.setVisibleFromRenderer(win.webContents, true, 'always');
  win.hide();
  assert.equal(win.isVisible(), false);
  assert.equal(f.controller.setVisibleFromRenderer(win.webContents, true, 'always'), true);
  assert.equal(win.isVisible(), true);
});

test('shortcut-only dismisses compact panels and rejects foreign or invalid visibility changes', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const win = windows[0];
  f.controller.setVisibleFromRenderer(win.webContents, true, 'shortcut');
  win.showInactive(); // The same host was revealed by a shortcut.
  f.controller.setPanelFromRenderer(win.webContents, 'chat');
  assert.equal(f.controller.setVisibleFromRenderer({}, true, 'always'), false);
  assert.equal(f.controller.setVisibleFromRenderer(win.webContents, true, 'invalid'), false);
  f.controller.collapsePanel();
  assert.equal(win.isVisible(), false);
});

test('switching display mode keeps an active panel until explicit dismissal', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const win = windows[0];
  f.controller.setVisibleFromRenderer(win.webContents, true, 'always');
  f.controller.setPanelFromRenderer(win.webContents, 'notifications');
  const bounds = win.getBounds();
  f.controller.setVisibleFromRenderer(win.webContents, true, 'shortcut');
  assert.equal(win.isVisible(), true);
  assert.deepEqual(win.getBounds(), bounds);
  f.controller.collapsePanel();
  assert.equal(win.isVisible(), false);
});

const menuRequest = {
  labels: {
    unread: 'Unread tasks',
    running: 'Running agents', waiting: 'Waiting for input', empty: 'None',
    unavailable: 'Agent activity unavailable', untitled: 'Untitled chat',
    openGhost: 'Open Ghost Mode', reset: 'Reset position', hide: 'Hide Cairnling',
  },
};

test('moving the companion preserves its native anchor across hide and show', (t) => {
  const f = fixture(t, { x: 1200, y: 650 });
  f.setUser('user-a');
  const win = windows[0];
  f.controller.moveByFromRenderer(win.webContents, { x: 680 - 1200, y: 380 - 650 });
  f.controller.setVisibleFromRenderer(win.webContents, false);
  f.controller.setVisibleFromRenderer(win.webContents, true);
  f.controller.dispose();
  assert.deepEqual(win.getBounds(), { x: 680, y: 380, width: 180, height: 176 });
  assert.deepEqual(f.values.get('petWindowBounds'), { x: 680, y: 380 });
});

test('compact panels resize around the pet and persist only the collapsed anchor', (t) => {
  const f = fixture(t, { x: 600, y: 200 });
  f.setUser('user-a');
  const win = windows[0];
  assert.equal(f.controller.setPanelFromRenderer({}, 'chat'), false);
  assert.equal(f.controller.setPanelFromRenderer(win.webContents, 'chat'), true);
  assert.equal(win.bounds.width, 520);
  assert.equal(win.bounds.x + win.bounds.width / 2, 690);
  f.controller.setPanelFromRenderer(win.webContents, 'notifications');
  assert.equal(win.bounds.width, 420);
  f.controller.collapsePanel();
  assert.deepEqual(win.bounds, { x: 600, y: 200, width: 180, height: 176 });
  f.controller.setPanelFromRenderer(win.webContents, 'notifications');
  f.controller.setVisibleFromRenderer(win.webContents, false);
  f.controller.setVisibleFromRenderer(win.webContents, true);
  assert.equal(win.bounds.width, 180, 'hiding and re-enabling cannot leave an expanded invisible hit area');
  f.controller.dispose();
  assert.deepEqual(f.values.get('petWindowBounds'), { x: 600, y: 200 });
});

test('notification navigation accepts only a task in the current projection', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const sender = windows[0].webContents;
  f.controller.publishActivityFromRenderer(f.mainWindow.webContents, {
    working: false, completedTurn: 0,
    notifications: { unread: [{ workspaceId: 'w', chatId: 'one', title: 'Done' }], waiting: [] },
  });
  assert.equal(f.controller.openNotificationFromRenderer(sender, { workspaceId: 'other', chatId: 'one' }), false);
  assert.equal(f.controller.openNotificationFromRenderer({}, { workspaceId: 'w', chatId: 'one' }), false);
  assert.equal(f.controller.openNotificationFromRenderer(sender, { workspaceId: 'w', chatId: 'one' }), true);
  assert.deepEqual(f.openedChats, [{ workspaceId: 'w', chatId: 'one' }]);
});

test('Pet stream requests remain discoverable and clickable with the main window closed', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const sender = windows[0].webContents;
  f.closeMain();
  const scope = { userId: 'user-a', workspaceId: 'pet', invocationId: 'invocation-a' };
  const waiting = [{ workspaceId: 'pet', chatId: 'input', title: 'Choose a folder', workspaceLabel: null, reason: 'input', detail: 'Which folder?' }];
  const local = { invocationId: scope.invocationId, observedChatKeys: ['pet\u001finput'], workingChatKeys: ['pet\u001finput'], waiting };
  assert.equal(f.controller.publishStreamActivityFromRenderer(sender, local, scope), true);
  const activity = f.controller.getActivityFromRenderer(sender);
  assert.deepEqual(activity.notifications.waiting, waiting);
  assert.equal(activity.unreadCount, 1);
  assert.equal(activity.working, false, 'a task waiting for the user is not currently working');
  f.controller.setPanelFromRenderer(sender, 'notifications');
  assert.equal(f.controller.openNotificationFromRenderer(sender, { workspaceId: 'pet', chatId: 'input' }), true);
  assert.equal(f.controller.getPanelFromRenderer(sender), null);
  assert.deepEqual(f.openedChats, [{ workspaceId: 'pet', chatId: 'input' }]);
  assert.equal(f.controller.publishStreamActivityFromRenderer(sender, { ...local, workingChatKeys: [], waiting: [] }, scope), true);
  assert.equal(f.controller.getActivityFromRenderer(sender).unreadCount, 0);
  assert.equal(f.controller.openNotificationFromRenderer(sender, { workspaceId: 'pet', chatId: 'input' }), false);
});

test('local Pet publication cannot overwrite global tasks or publish another account, workspace or invocation', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const sender = windows[0].webContents;
  const scope = { userId: 'user-a', workspaceId: 'pet', invocationId: 'invocation-a' };
  const local = { invocationId: scope.invocationId, observedChatKeys: ['pet\u001fbusy'], workingChatKeys: ['pet\u001fbusy'], waiting: [] };
  f.controller.publishActivityFromRenderer(f.mainWindow.webContents, {
    working: true, completedTurn: 2, workingChatKeys: ['project\u001fbusy'],
    notifications: { unread: [{ workspaceId: 'project', chatId: 'done', title: 'Done' }], waiting: [] },
  });
  assert.equal(f.controller.publishStreamActivityFromRenderer(sender, local, scope), true);
  assert.deepEqual(f.controller.getActivityFromRenderer(sender).workingChatKeys, ['project\u001fbusy', 'pet\u001fbusy']);
  assert.equal(f.controller.getActivityFromRenderer(sender).completedTurn, 2);
  const previous = f.controller.getActivityFromRenderer(sender);
  for (const [request, owner, source] of [
    [local, scope, {}],
    [local, scope, f.mainWindow.webContents],
    [local, { ...scope, userId: 'user-b' }, sender],
    [{ ...local, invocationId: 'stale' }, scope, sender],
    [{ ...local, observedChatKeys: ['other\u001fbusy'] }, scope, sender],
    [{ ...local, workingChatKeys: ['other\u001fbusy'] }, scope, sender],
    [{ ...local, waiting: [{ workspaceId: 'other', chatId: 'busy', title: 'Foreign' }] }, scope, sender],
    [{ ...local, waiting: [{ workspaceId: 'pet', chatId: 'unknown', title: 'Not observed' }] }, scope, sender],
    [{ ...local, waiting: [{ workspaceId: 'pet', chatId: 'busy', title: 'Too long', detail: 'x'.repeat(2001) }] }, scope, sender],
    [{ ...local, observedChatKeys: Array.from({ length: 501 }, (_, i) => `pet\u001f${i}`) }, scope, sender],
  ]) {
    assert.equal(f.controller.publishStreamActivityFromRenderer(source, request, owner), false);
    assert.equal(f.controller.getActivityFromRenderer(sender), previous);
  }
  f.setUser('user-b');
  assert.equal(f.controller.publishStreamActivityFromRenderer(sender, local, scope), false);
  assert.equal(f.controller.getActivityFromRenderer(windows[1].webContents).working, false);
});

test('saved unread cursors reach Pet before a chat invocation, even with main closed', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const sender = windows[0].webContents;
  f.workspaceRecords.set('pet', { kind: 'local', label: 'Internal Pet workspace', isProjectless: true });
  f.workspaceRecords.set('project', { kind: 'ssh', label: 'Release hardening' });
  f.closeMain();
  const unread = [
    { workspaceId: 'pet', chatId: 'pet-done', title: 'Answer from Pet' },
    { workspaceId: 'project', chatId: 'project-done', title: 'Project finished' },
  ];
  f.controller.setUnreadChats(unread);
  const activity = f.controller.getActivityFromRenderer(sender);
  assert.equal(activity.unreadCount, 2);
  assert.deepEqual(activity.notifications.unread, [
    { ...unread[0], workspaceLabel: null, reason: 'completed' },
    { ...unread[1], workspaceLabel: 'Release hardening', reason: 'completed' },
  ]);
  assert.equal(f.controller.openNotificationFromRenderer(sender, { workspaceId: 'pet', chatId: 'pet-done' }), true);
  f.controller.setUnreadChats([unread[1]]);
  assert.equal(f.controller.getActivityFromRenderer(sender).unreadCount, 1);
  assert.equal(f.controller.openNotificationFromRenderer(sender, { workspaceId: 'pet', chatId: 'pet-done' }), false);
  assert.deepEqual(f.openedChats, [{ workspaceId: 'pet', chatId: 'pet-done' }]);
  f.setUser('user-b');
  assert.equal(f.controller.getActivityFromRenderer(windows[1].webContents).notifications, undefined);
});

test('a shared cursor projection cannot be erased or revived by main activity cleanup', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const sender = windows[0].webContents;
  const unread = [{ workspaceId: 'pet', chatId: 'done', title: 'Answer from Pet' }];
  f.controller.setUnreadChats(unread);
  f.controller.publishActivityFromRenderer(f.mainWindow.webContents, {
    working: false, completedTurn: 0, notifications: { unread: [], waiting: [] },
  });
  assert.equal(f.controller.getActivityFromRenderer(sender).unreadCount, 1);
  f.controller.setUnreadChats([]);
  f.controller.publishActivityFromRenderer(f.mainWindow.webContents, {
    working: false, completedTurn: 1, notifications: { unread, waiting: [] },
  });
  assert.deepEqual(f.controller.getActivityFromRenderer(sender).notifications.unread, []);
  assert.equal(f.controller.getActivityFromRenderer(sender).unreadCount, 0);
  assert.equal(f.controller.openNotificationFromRenderer(sender, { workspaceId: 'pet', chatId: 'done' }), false);
});

test('unread cursors follow sidebar priority without losing the underlying completion', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const sender = windows[0].webContents;
  const row = { workspaceId: 'pet', chatId: 'done', title: 'Pet chat' };
  f.controller.setUnreadChats([row]);
  f.controller.publishActivityFromRenderer(f.mainWindow.webContents, {
    working: true, completedTurn: 0, workingChatKeys: ['pet\u001fdone'],
    notifications: { unread: [], waiting: [] },
  });
  assert.equal(f.controller.getActivityFromRenderer(sender).unreadCount, 0);
  f.controller.publishActivityFromRenderer(f.mainWindow.webContents, {
    working: false, completedTurn: 0, workingChatKeys: [],
    notifications: { unread: [], waiting: [row] },
  });
  assert.equal(f.controller.getActivityFromRenderer(sender).unreadCount, 1);
  assert.deepEqual(f.controller.getActivityFromRenderer(sender).notifications.unread, []);
  f.controller.publishActivityFromRenderer(f.mainWindow.webContents, {
    working: false, completedTurn: 0, workingChatKeys: [],
    notifications: { unread: [], waiting: [] },
  });
  assert.equal(f.controller.getActivityFromRenderer(sender).notifications.unread[0].chatId, 'done');
});

test('background Runtime activity supplies Pet counts and input-needed navigation without a main renderer', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const sender = windows[0].webContents;
  f.closeMain();
  const input = { workspaceId: 'local', chatId: 'input', title: 'Choose a folder' };
  assert.equal(f.controller.observeRuntimeActivity({ userId: 'user-a', tasks: {
    running: [{ workspaceId: 'local', chatId: 'one', title: 'Same' }, { workspaceId: 'remote', chatId: 'one', title: 'Same' }, input],
    waitingForInput: [input],
  } }), true);
  const activity = f.controller.getActivityFromRenderer(sender);
  assert.equal(activity.activityKnown, true);
  assert.deepEqual(activity.workingChatKeys, ['local\u001fone', 'remote\u001fone']);
  assert.equal(activity.notifications.waiting.length, 1);
  assert.equal(activity.unreadCount, 1);
  assert.equal(f.controller.openNotificationFromRenderer(sender, { workspaceId: 'local', chatId: 'input' }), true);
  assert.deepEqual(f.openedChats, [{ workspaceId: 'local', chatId: 'input' }]);
  f.controller.observeRuntimeActivity({ userId: 'user-a', tasks: { running: [], waitingForInput: [] } });
  assert.equal(f.controller.getActivityFromRenderer(sender).working, false);
  assert.equal(f.controller.getActivityFromRenderer(sender).unreadCount, 0, 'a task stopping does not fabricate an unread completion');
});

test('unavailable background activity is unknown, and late account observations cannot replace current activity', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const sender = windows[0].webContents;
  f.closeMain();
  const tasks = { running: [{ workspaceId: 'w', chatId: 'one', title: 'Running' }], waitingForInput: [] };
  f.controller.observeRuntimeActivity({ userId: 'user-a', tasks });
  assert.equal(f.controller.getActivityFromRenderer(sender).working, true);
  f.controller.observeRuntimeActivity({ userId: 'user-a', tasks: null });
  assert.equal(f.controller.getActivityFromRenderer(sender).activityKnown, false);
  assert.equal(f.controller.getActivityFromRenderer(sender).notifications, undefined);
  f.setUser('user-b');
  assert.equal(f.controller.observeRuntimeActivity({ userId: 'user-a', tasks }), false);
  assert.equal(f.controller.getActivityFromRenderer(windows[1].webContents).working, false);
});

test('closing the main renderer does not leave its old running keys in a fresh Runtime count', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const sender = windows[0].webContents;
  f.controller.publishActivityFromRenderer(f.mainWindow.webContents,
    { working: true, completedTurn: 0, workingChatKeys: ['w\u001fold'] });
  f.closeMain();
  f.controller.observeRuntimeActivity({ userId: 'user-a', tasks: { running: [], waitingForInput: [] } });
  assert.equal(f.controller.getActivityFromRenderer(sender).working, false);
  assert.deepEqual(f.controller.getActivityFromRenderer(sender).workingChatKeys, []);
});

test('a reopened main window does not revive the closed one\'s running or waiting tasks', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const sender = windows[0].webContents;
  f.controller.publishActivityFromRenderer(f.mainWindow.webContents, { working: true, completedTurn: 0,
    workingChatKeys: ['w\u001fold'], notifications: { unread: [], waiting: [{ workspaceId: 'w', chatId: 'asking', title: 'Needs input' }] } });
  f.closeMain();
  f.reopenMain();
  f.controller.observeRuntimeActivity({ userId: 'user-a', tasks: { running: [], waitingForInput: [] } });
  assert.equal(f.controller.getActivityFromRenderer(sender).working, false);
  assert.deepEqual(f.controller.getActivityFromRenderer(sender).notifications.waiting, []);
  f.controller.publishActivityFromRenderer(f.mainWindow.webContents, { working: true, completedTurn: 0, workingChatKeys: ['w\u001fnew'] });
  assert.deepEqual(f.controller.getActivityFromRenderer(sender).workingChatKeys, ['w\u001fnew']);
});

test('a recreated Pet starts from the current projection, not the closed main window\'s tasks', async (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  f.controller.publishActivityFromRenderer(f.mainWindow.webContents,
    { working: true, completedTurn: 0, workingChatKeys: ['w\u001fold'] });
  f.closeMain();
  windows[0].destroy();
  await f.controller.ready();
  assert.equal(windows.length, 2);
  assert.equal(f.controller.getActivityFromRenderer(windows[1].webContents).working, false);
  assert.deepEqual(f.controller.getActivityFromRenderer(windows[1].webContents).workingChatKeys, []);
});

test('background input requests keep project labels and explicitly identify Pet as No project', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  f.closeMain();
  f.workspaceRecords.set('local', { kind: 'local', label: 'Runtime hardening' });
  f.workspaceRecords.set('pet', { kind: 'local', label: 'Private storage directory', isProjectless: true });
  f.workspaceRecords.set('remote', { kind: 'ssh', label: 'Connected remote project' });
  f.controller.observeRuntimeActivity({ userId: 'user-a', tasks: { running: [], waitingForInput:
    ['local', 'pet', 'remote', 'missing'].map((workspaceId) => ({ workspaceId, chatId: 'input', title: 'Choose a folder' })),
  } });
  assert.deepEqual(f.controller.getActivityFromRenderer(windows[0].webContents).notifications.waiting
    .map((row) => row.workspaceLabel), ['Runtime hardening', null, 'Connected remote project', undefined]);
});

test('chat preparation rejects foreign senders and late responses after logout', async (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  let resolve;
  let calls = 0;
  const prepare = () => { calls++; return new Promise((done) => { resolve = done; }); };
  assert.equal(await f.controller.prepareChatFromRenderer({}, prepare), null);
  assert.equal(calls, 0);
  const result = f.controller.prepareChatFromRenderer(windows[0].webContents, prepare);
  f.setUser(null);
  resolve({ chatId: 'old-account-chat' });
  assert.equal(await result, null);
});

test('unread badge and native menu share the desktop projection and clear on account change', async (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const win = windows[0];
  f.controller.setUnreadChats([
    { workspaceId: 'w', chatId: 'one', title: 'Finished task' },
    { workspaceId: 'w', chatId: 'one', title: 'Finished task' },
  ]);
  assert.equal(f.controller.getActivityFromRenderer(win.webContents).unreadCount, 1);
  const pending = f.controller.showMenuFromRenderer(win.webContents, menuRequest);
  await flush();
  assert.ok(menus[0].items.some((item) => item.label === 'Unread tasks: 1'));
  menus[0].items.find((item) => item.label === 'Finished task').click();
  await pending;
  assert.deepEqual(f.openedChats, [{ workspaceId: 'w', chatId: 'one' }]);
  f.controller.setUnreadChats([]);
  assert.equal(win.messages.at(-1).value.unreadCount, 0);
  f.setUser('user-b');
  assert.equal(f.controller.getActivityFromRenderer(windows[1].webContents).unreadCount, 0);
});
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('bell panel uses the sidebar projection, includes input-needed chats and clears resolved rows', async (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const win = windows[0];
  const notifications = {
    unread: [{ workspaceId: 'w', chatId: 'done', title: 'Done task' }],
    waiting: [{ workspaceId: 'w', chatId: 'approve', title: 'Needs approval' }],
  };
  assert.equal(f.controller.publishActivityFromRenderer({}, { working: false, completedTurn: 0, notifications }), false);
  assert.equal(f.controller.publishActivityFromRenderer(f.mainWindow.webContents, { working: false, completedTurn: 0, notifications }), true);
  assert.equal(f.controller.getActivityFromRenderer(win.webContents).unreadCount, 2);
  f.controller.setPanelFromRenderer(win.webContents, 'notifications');
  assert.equal(activityRequests.length, 0, 'opening the bell does not create another activity poll');
  assert.equal(menus.length, 0, 'bell never creates a native menu');
  assert.deepEqual(f.controller.getActivityFromRenderer(win.webContents).notifications, notifications);
  f.controller.openNotificationFromRenderer(win.webContents, { workspaceId: 'w', chatId: 'approve' });
  assert.deepEqual(f.openedChats, [{ workspaceId: 'w', chatId: 'approve' }]);
  f.controller.publishActivityFromRenderer(f.mainWindow.webContents, { working: false, completedTurn: 0, notifications: { unread: [], waiting: [] } });
  assert.equal(f.controller.getActivityFromRenderer(win.webContents).unreadCount, 0);
  assert.equal(f.controller.publishActivityFromRenderer(f.mainWindow.webContents, { working: false, completedTurn: 0, notifications: { unread: [{}], waiting: [] } }), false);
});

test('pet menu shows fresh runtime agents across workspaces and opens the selected chat', async (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  f.runtimeUrls.push('http://remote-runtime');
  activityResponses.set('http://local-runtime', {
    active: true, turns: 1, background_tasks: 0, waiting_for_input: 1,
    running_chats: [{ chat_id: 'chat-a', workspace_id: 'workspace-a', title: 'Fix & test\nbuild' }],
    waiting_for_input_chats: [{ chat_id: 'chat-b', workspace_id: 'workspace-b', title: 'Review change' }],
  });
  activityResponses.set('http://remote-runtime', {
    active: true, turns: 1, background_tasks: 0, waiting_for_input: 0,
    running_chats: [{ chat_id: 'chat-c', workspace_id: 'workspace-c', title: 'Remote task' }],
    waiting_for_input_chats: [],
  });
  const result = f.controller.showMenuFromRenderer(windows[0].webContents, menuRequest);
  await flush();
  const menu = menus[0];
  assert.ok(menu, 'an authenticated pet should receive an activity menu');
  assert.deepEqual(menu.items.filter((item) => item.label).map((item) => item.label), [
    'Open Ghost Mode', 'Unread tasks: 0', 'None', 'Running agents: 2', 'Fix && test build', 'Remote task',
    'Waiting for input: 1', 'Review change', 'Reset position', 'Hide Cairnling',
  ]);
  menu.items.find((item) => item.label === 'Remote task').click();
  assert.deepEqual(f.openedChats, [{ workspaceId: 'workspace-c', chatId: 'chat-c' }]);
  assert.equal(await result, null);
});

test('unavailable activity is not shown as zero and Ghost remains usable', async (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  activityResponses.set('http://local-runtime', null);
  const result = f.controller.showMenuFromRenderer(windows[0].webContents, menuRequest);
  await flush();
  const menu = menus[0];
  assert.ok(menu.items.some((item) => item.label === 'Agent activity unavailable' && item.enabled === false));
  assert.ok(!menu.items.some((item) => item.label?.startsWith('Running agents:')));
  menu.items.find((item) => item.label === 'Open Ghost Mode').click();
  assert.equal(await result, 'openGhost');
});

test('logout during an activity request prevents the old pet from displaying a menu', async (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  let resolveActivity;
  activityResponses.set('http://local-runtime', new Promise((resolve) => { resolveActivity = resolve; }));
  const result = f.controller.showMenuFromRenderer(windows[0].webContents, menuRequest);
  f.setUser('user-b');
  resolveActivity(null);
  assert.equal(await result, null);
  assert.equal(menus.length, 0);
});

test('only the pet and authenticated main window can reset the native position', (t) => {
  const f = fixture(t, { x: 400, y: 200 });
  f.setUser('user-a');
  const win = windows[0];
  assert.equal(f.controller.resetPositionFromRenderer({}), false);
  assert.equal(win.bounds.x, 400);
  assert.equal(f.controller.resetPositionFromRenderer(f.mainWindow.webContents), true);
  assert.deepEqual(f.values.get('petWindowBounds'), { x: 1228, y: 692 });
  assert.equal(f.controller.resetPositionFromRenderer(win.webContents), true);
});

test('native pet menu returns a selected action once and rejects foreign renderers', async (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const request = menuRequest;
  assert.equal(await f.controller.showMenuFromRenderer({}, request), null);
  assert.equal(menus.length, 0);
  const result = f.controller.showMenuFromRenderer(windows[0].webContents, request);
  await flush();
  const menu = menus[0];
  assert.equal(menu.items.find((item) => item.label === 'Running agents: 0').enabled, false);
  assert.deepEqual(activityRequests, ['http://local-runtime'], 'foreign renderer must not fetch activity');
  menu.items.find((item) => item.label === 'Hide Cairnling').click();
  menu.options.callback();
  assert.equal(await result, 'hide');
});

test('opening the menu again refreshes completed work instead of reusing stale counts', async (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  activityResponses.set('http://local-runtime', {
    active: true, turns: 1, background_tasks: 0, waiting_for_input: 0,
    running_chats: [{ chat_id: 'chat-a', workspace_id: 'workspace-a', title: 'Finishing task' }],
    waiting_for_input_chats: [],
  });
  const first = f.controller.showMenuFromRenderer(windows[0].webContents, menuRequest);
  await flush();
  assert.ok(menus[0].items.some((item) => item.label === 'Running agents: 1'));
  menus[0].options.callback();
  await first;
  activityResponses.set('http://local-runtime', {
    active: false, turns: 0, background_tasks: 0, waiting_for_input: 0,
    running_chats: [], waiting_for_input_chats: [],
  });
  const second = f.controller.showMenuFromRenderer(windows[0].webContents, menuRequest);
  await flush();
  assert.ok(menus[1].items.some((item) => item.label === 'Running agents: 0'));
  assert.ok(!menus[1].items.some((item) => item.label === 'Finishing task'));
  menus[1].options.callback();
  await second;
});

test('a menu belonging to a previous account cannot open its chat', async (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  activityResponses.set('http://local-runtime', {
    active: true, turns: 1, background_tasks: 0, waiting_for_input: 0,
    running_chats: [{ chat_id: 'private-chat', workspace_id: 'workspace-a', title: 'Private task' }],
    waiting_for_input_chats: [],
  });
  const result = f.controller.showMenuFromRenderer(windows[0].webContents, menuRequest);
  await flush();
  f.setUser('user-b');
  menus[0].items.find((item) => item.label === 'Private task').click();
  assert.deepEqual(f.openedChats, []);
  assert.equal(await result, null);
});

test('only the main renderer can publish task activity to the floating pet', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const win = windows[0];
  assert.equal(f.controller.publishActivityFromRenderer({}, { working: true, completedTurn: 1 }), false);
  assert.equal(win.messages.length, 0);
  assert.equal(f.controller.publishActivityFromRenderer(f.mainWindow.webContents, { working: true, completedTurn: 1 }), true);
  assert.deepEqual(win.messages.at(-1), {
    channel: 'desktop-pet:activity-changed',
    value: { working: true, completedTurn: 1, unreadCount: 0 },
  });
});

test('working task identities are bounded, copied and deduplicated independently of unread counts', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const win = windows[0];
  const keys = ['w\u001fa', 'w\u001fb', 'w\u001fa'];
  const activity = { working: true, completedTurn: 1, workingChatKeys: keys };
  assert.equal(f.controller.publishActivityFromRenderer(win.webContents, activity), false);
  assert.equal(f.controller.publishActivityFromRenderer(f.mainWindow.webContents, activity), true);
  keys.push('w\u001flater');
  assert.deepEqual(f.controller.getActivityFromRenderer(win.webContents), {
    working: true, completedTurn: 1, unreadCount: 0, workingChatKeys: ['w\u001fa', 'w\u001fb'],
  });
  assert.equal(f.controller.publishActivityFromRenderer(f.mainWindow.webContents, {
    working: false, completedTurn: 2, workingChatKeys: [],
  }), true);
  assert.deepEqual(f.controller.getActivityFromRenderer(win.webContents).workingChatKeys, []);
  f.setUser('user-b');
  assert.equal(f.controller.getActivityFromRenderer(windows[1].webContents).working, false);
  assert.equal(f.controller.getActivityFromRenderer(windows[1].webContents).workingChatKeys, undefined);
});

test('invalid running-task IPC does not replace the last valid activity', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const sender = f.mainWindow.webContents;
  const valid = { working: true, completedTurn: 1, workingChatKeys: ['w\u001fa'] };
  assert.equal(f.controller.publishActivityFromRenderer(sender, valid), true);
  const previous = f.controller.getActivityFromRenderer(windows[0].webContents);
  for (const workingChatKeys of [null, 'w\u001fa', [1], ['missing-separator'], ['\u001fa'], ['w\u001f'],
    ['w\u001fa\u001fb'], [`${'w'.repeat(513)}\u001fa`], Array(501).fill('w\u001fa'), []]) {
    assert.equal(f.controller.publishActivityFromRenderer(sender, { ...valid, workingChatKeys }), false);
    assert.equal(f.controller.getActivityFromRenderer(windows[0].webContents), previous);
  }
  assert.equal(f.controller.publishActivityFromRenderer(sender, { ...valid, working: false }), false);
});

test('dragging follows the OS cursor from where it began and saves where it ends', (t) => {
  const f = fixture(t, { x: 600, y: 300 });
  f.setUser('user-a');
  const win = windows[0];
  cursor = { x: 690, y: 388 };
  assert.equal(f.controller.dragFromRenderer(win.webContents, 'start'), true);
  cursor = { x: 590, y: 328 };
  assert.equal(f.controller.dragFromRenderer(win.webContents, 'move'), true);
  assert.deepEqual(win.getBounds(), { x: 500, y: 240, width: 180, height: 176 });
  assert.equal(f.controller.dragFromRenderer(win.webContents, 'end'), true);
  assert.deepEqual(f.values.get('petWindowBounds'), { x: 500, y: 240 });
  assert.match(logs.at(-1)[1], /drag end after 1 moves: cursor 690,388 -> 590,328, window 600,300 -> 500,240/);
  // No drag in progress, another renderer, or an unknown phase does nothing.
  assert.equal(f.controller.dragFromRenderer(win.webContents, 'move'), false);
  assert.equal(f.controller.dragFromRenderer({}, 'start'), false);
  assert.equal(f.controller.dragFromRenderer(win.webContents, 'start'), true);
  assert.equal(f.controller.dragFromRenderer(win.webContents, 'sideways'), false);
  assert.deepEqual(win.getBounds(), { x: 500, y: 240, width: 180, height: 176 });
});

test('a press without movement saves nothing, and a window that does not land where placed is reported', (t) => {
  const f = fixture(t, { x: 600, y: 300 });
  f.setUser('user-a');
  const win = windows[0];
  f.values.delete('petWindowBounds');
  cursor = { x: 690, y: 388 };
  f.controller.dragFromRenderer(win.webContents, 'start');
  f.controller.dragFromRenderer(win.webContents, 'end');
  assert.equal(f.values.has('petWindowBounds'), false);
  assert.match(logs.at(-1)[1], /drag end after 0 moves/);
  // A window manager that refuses the move.
  win.setBounds = () => {};
  f.controller.dragFromRenderer(win.webContents, 'start');
  cursor = { x: 590, y: 328 };
  f.controller.dragFromRenderer(win.webContents, 'move');
  f.controller.dragFromRenderer(win.webContents, 'move');
  assert.deepEqual(logs.filter(([level]) => level === 'warn').map(([, line]) => line),
    ['[desktop-pet] drag placed the window at 600,300, not 500,240']);
});

test('on a scaled Windows display a drag keeps the size it set, not the rounded size it reads back', (t) => {
  const f = fixture(t, { x: 600, y: 300 });
  f.setUser('user-a');
  const win = windows[0];
  // At 125%, Windows reports a size rounded up from pixels, by where the window is.
  const actual = win.getBounds.bind(win);
  win.getBounds = () => {
    const bounds = actual();
    return { ...bounds, width: bounds.width + (bounds.x % 4 ? 2 : 0), height: bounds.height + (bounds.y % 4 ? 2 : 0) };
  };
  // Electron's setPosition applies the size it reads.
  win.setPosition = (x, y) => { const { width, height } = win.getBounds(); win.setBounds({ x, y, width, height }); };
  cursor = { x: 690, y: 388 };
  f.controller.dragFromRenderer(win.webContents, 'start');
  for (let step = 1; step <= 5; step++) {
    cursor = { x: 690 - step * 7, y: 388 - step * 3 };
    f.controller.dragFromRenderer(win.webContents, 'move');
  }
  f.controller.dragFromRenderer(win.webContents, 'end');
  assert.deepEqual(actual(), { x: 565, y: 285, width: 180, height: 176 });
});

test('a drag past the screen edge stops the Pet at the edge instead of leaving it behind', (t) => {
  const f = fixture(t, { x: 1200, y: 650 });
  f.setUser('user-a');
  const win = windows[0];
  cursor = { x: 1290, y: 738 };
  f.controller.dragFromRenderer(win.webContents, 'start');
  cursor = { x: 1390, y: 838 };
  f.controller.dragFromRenderer(win.webContents, 'move');
  assert.deepEqual(win.getBounds(), { x: 1260, y: 724, width: 180, height: 176 });
});

test('dragging onto another monitor moves the Pet there, even while it straddles both', (t) => {
  displays.push({ workArea: { x: 1440, y: 0, width: 1920, height: 1080 } });
  t.after(() => { displays.pop(); });
  const f = fixture(t, { x: 1200, y: 650 });
  f.setUser('user-a');
  const win = windows[0];
  cursor = { x: 1290, y: 738 };
  f.controller.dragFromRenderer(win.webContents, 'start');
  cursor = { x: 1460, y: 738 };
  f.controller.dragFromRenderer(win.webContents, 'move');
  assert.deepEqual(win.getBounds(), { x: 1440, y: 650, width: 180, height: 176 });
  cursor = { x: 1800, y: 900 };
  f.controller.dragFromRenderer(win.webContents, 'move');
  assert.deepEqual(win.getBounds(), { x: 1710, y: 812, width: 180, height: 176 });
});

test('cancelling a drag puts the Pet back where the drag began', (t) => {
  const f = fixture(t, { x: 600, y: 300 });
  f.setUser('user-a');
  const win = windows[0];
  cursor = { x: 690, y: 388 };
  f.controller.dragFromRenderer(win.webContents, 'start');
  cursor = { x: 400, y: 200 };
  f.controller.dragFromRenderer(win.webContents, 'move');
  assert.equal(f.controller.dragFromRenderer(win.webContents, 'cancel'), true);
  assert.deepEqual(win.getBounds(), { x: 600, y: 300, width: 180, height: 176 });
});

test('keyboard steps move from where the Pet is, stop at the screen edge, and ignore bad input', (t) => {
  const f = fixture(t, { x: 1200, y: 650 });
  f.setUser('user-a');
  const win = windows[0];
  assert.equal(f.controller.moveByFromRenderer(win.webContents, { x: -16, y: 0 }), true);
  assert.deepEqual(win.getBounds(), { x: 1184, y: 650, width: 180, height: 176 });
  assert.equal(f.controller.moveByFromRenderer(win.webContents, { x: 480, y: 48 }), true);
  assert.deepEqual(win.getBounds(), { x: 1260, y: 698, width: 180, height: 176 });
  for (const step of [{ x: NaN, y: 0 }, { x: Infinity, y: 0 }, { x: '16', y: 0 }, null]) {
    assert.equal(f.controller.moveByFromRenderer(win.webContents, step), false);
  }
  assert.equal(f.controller.moveByFromRenderer({}, { x: 16, y: 0 }), false);
  f.controller.dispose();
  assert.deepEqual(f.values.get('petWindowBounds'), { x: 1260, y: 698 });
});

test('restores a valid position and discards a disconnected-display position', (t) => {
  const f = fixture(t, { x: 550, y: 400 });
  f.setUser('user-a');
  assert.equal(windows[0].bounds.x, 550);
  assert.equal(windows[0].bounds.y, 400);
  f.setUser(null);
  assert.equal(windows[0].isDestroyed(), true);
  f.values.set('petWindowBounds', { x: 8000, y: 8000 });
  f.setUser('user-b');
  assert.ok(windows[1].bounds.x < 1440);
  assert.ok(windows[1].bounds.y < 900);
});

test('logout destroys the pet and stale renderer cannot reveal it', (t) => {
  const f = fixture(t);
  f.setUser('user-a');
  const win = windows[0];
  f.controller.setVisibleFromRenderer(win.webContents, true);
  f.setUser(null);
  assert.equal(win.isDestroyed(), true);
  assert.equal(f.controller.setVisibleFromRenderer(win.webContents, true), false);
});
