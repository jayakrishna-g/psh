const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const test = require('node:test');

const originalLoad = Module._load;
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
Object.defineProperty(process, 'platform', { value: 'win32' });

const trays = [];
class FakeTray extends EventEmitter {
  constructor() {
    super();
    this.popups = [];
    trays.push(this);
  }
  setToolTip(value) { this.tooltip = value; }
  setContextMenu(menu) { this.contextMenu = menu; }
  popUpContextMenu(menu) { this.popups.push(menu); }
  destroy() { this.destroyed = true; }
}

Module._load = function (request, parent, isMain) {
  if (request === 'electron') return {
    app: { getAppPath: () => '/test/cairnly' },
    Menu: { buildFromTemplate: (items) => ({ items }) },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize() { return this; }, setTemplateImage() {} }) },
    nativeTheme: new EventEmitter(),
    shell: { openPath: async () => '' },
    Tray: FakeTray,
  };
  if (request === 'electron-log/main.js') return { warn() {} };
  return originalLoad.call(this, request, parent, isMain);
};
require('tsx/cjs');
const { RuntimeTrayController } = require('../src/main/app/runtime-tray.ts');
Module._load = originalLoad;

test.after(() => Object.defineProperty(process, 'platform', originalPlatform));

function fixture(t, getRuntimeStatus) {
  trays.length = 0;
  const opened = { app: 0, newChat: 0, quit: 0 };
  const controller = new RuntimeTrayController({
    appName: 'Cairnly',
    autostart: { status: async () => ({ supported: true, registered: false, enabled: false, requiresApproval: false, pathMismatch: false, detail: null }) },
    getRuntimeStatus,
    getAuthenticatedUser: () => null,
    getStartAtLoginDesired: () => false,
    setStartAtLoginDesired: async () => {},
    startRuntime: async () => {},
    stopRuntime: async () => {},
    restartRuntime: async () => {},
    openApp: () => { opened.app++; },
    newChat: () => { opened.newChat++; },
    openChat: () => {},
    quitCompletely: () => { opened.quit++; },
    runtimeHome: '/test/runtime',
    logsDir: '/test/logs',
  });
  t.after(() => controller.dispose());
  return { controller, opened };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('Windows tray left-click opens Cairnly while a stalled status check cannot block startup', async (t) => {
  const f = fixture(t, () => new Promise(() => {}));
  let started = false;
  void f.controller.start().then(() => { started = true; });
  await flush();
  assert.equal(started, true, 'tray startup must not wait for runtime status');
  trays[0].emit('click');
  assert.equal(f.opened.app, 1);
});

test('Windows tray right-click has a working menu before runtime status arrives', async (t) => {
  const f = fixture(t, () => new Promise(() => {}));
  void f.controller.start();
  await flush();
  assert.equal(trays[0].contextMenu, undefined, 'explicit Windows right-click handling owns the menu');
  trays[0].emit('right-click');
  const menu = trays[0].popups.at(-1);
  assert.ok(menu, 'a native menu is available immediately');
  menu.items.find((item) => item.label === 'New Chat').click();
  menu.items.find((item) => item.label === 'Quit Cairnly Completely').click();
  assert.deepEqual(f.opened, { app: 0, newChat: 1, quit: 1 });
});

test('Windows tray keeps its menu after a status error and installs the full menu on retry', async (t) => {
  let attempts = 0;
  const f = fixture(t, async () => {
    attempts++;
    if (attempts === 1) throw new Error('status unavailable');
    return {
      lifecycle: 'running', runtimeUrl: 'http://local-runtime', pid: 12, port: 8000,
      version: 'test', restartAttempt: 0, manuallyStopped: false,
    };
  });
  await f.controller.start();
  await flush();
  trays[0].emit('right-click');
  assert.ok(trays[0].popups.at(-1).items.some((item) => item.label === 'Checking runtime…'));
  await f.controller.refresh();
  trays[0].emit('right-click');
  assert.ok(trays[0].popups.at(-1).items.some((item) => item.label === 'Developer'));
  assert.equal(attempts, 2);
});

test('macOS retains its native context menu without a competing click handler', async (t) => {
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  try {
    const f = fixture(t, async () => ({
      lifecycle: 'running', runtimeUrl: 'http://local-runtime', pid: 12, port: 8000,
      version: 'test', restartAttempt: 0, manuallyStopped: false,
    }));
    await f.controller.start();
    await flush();
    const tray = trays[0];
    assert.ok(tray.contextMenu);
    assert.equal(tray.contextMenu.items.some((item) => item.label === 'Developer'), true);
    tray.emit('click');
    assert.equal(f.opened.app, 0);
  } finally {
    Object.defineProperty(process, 'platform', { value: 'win32' });
  }
});
