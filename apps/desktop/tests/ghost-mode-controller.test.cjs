const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const test = require('node:test');

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

const windows = [];
class FakeWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.visible = false;
    this.destroyed = false;
    this.shows = 0;
    this.focused = false;
    this.alwaysOnTop = options.alwaysOnTop;
    this.raises = 0;
    this.messages = [];
    this.bounds = { x: options.x ?? 0, y: options.y ?? 0, width: options.width, height: options.height };
    this.webContents = {
      isDestroyed: () => this.destroyed,
      isDevToolsOpened: () => false,
      send: (channel, payload) => this.messages.push({ channel, payload }),
    };
    windows.push(this);
  }
  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  isFocused() { return this.focused; }
  show() { this.visible = true; this.shows += 1; }
  showInactive() { this.visible = true; }
  focus() { this.focused = true; }
  isAlwaysOnTop() { return this.alwaysOnTop; }
  setAlwaysOnTop(value) { this.alwaysOnTop = value; }
  moveTop() { this.raises++; }
  hide() { this.visible = false; this.focused = false; }
  destroy() { this.destroyed = true; this.visible = false; this.emit('closed'); }
  loadFile() { return Promise.resolve(); }
  loadURL() { return Promise.resolve(); }
  setVisibleOnAllWorkspaces() {}
  getBounds() { return { ...this.bounds }; }
  getSize() { return [this.bounds.width, this.bounds.height]; }
  setPosition(x, y) { Object.assign(this.bounds, { x, y }); this.emit('move'); }
  setMinimumSize(width, height) { this.minimumSize = [width, height]; }
  getMinimumSize() { return this.minimumSize ?? [640, 400]; }
  setSize(width, height) { Object.assign(this.bounds, { width, height }); this.emit('resize'); }
  setBounds(bounds) {
    const moved = bounds.x !== this.bounds.x || bounds.y !== this.bounds.y;
    const resized = bounds.width !== this.bounds.width || bounds.height !== this.bounds.height;
    Object.assign(this.bounds, bounds);
    if (moved) this.emit('move');
    if (resized) this.emit('resize');
  }
}

let createCalls = 0;
let latestChat = async () => ({ chat_id: 'chat-a' });
let createChatImpl = async () => ({ chat_id: `new-${++createCalls}` });
const registeredShortcuts = new Map();
const unavailableShortcuts = new Set();
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return {
    app: { getAppPath: () => '/test/cairnly' },
    BrowserWindow: FakeWindow,
    globalShortcut: {
      register: (accelerator, callback) => {
        if (unavailableShortcuts.has(accelerator)) return false;
        registeredShortcuts.set(accelerator, callback);
        return true;
      },
      unregister: (accelerator) => registeredShortcuts.delete(accelerator),
      isRegistered: (accelerator) => registeredShortcuts.has(accelerator),
    },
    screen: {
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    },
  };
  if (request === 'electron-log/main.js') return { info() {}, warn() {} };
  if (request === 'cairnly-runtime-bindings/node') return { fetchRuntimeActivity: async () => null };
  if (request === 'cairnly-runtime-bindings/api') return {
    fetchLatestChat: (...args) => latestChat(...args),
    createChat: (...args) => createChatImpl(...args),
  };
  if (parent?.filename.endsWith('/app/ghost-mode.ts')) {
    if (request === 'node:fs/promises') return { mkdir: async () => {} };
    if (request.endsWith('/runtime-paths.js')) return { runtimeHomePaths: () => ({ cairnlyHome: '/test/cairnly' }) };
  }
  return originalLoad.call(this, request, parent, isMain);
};
require('tsx/cjs');
const { GhostModeController } = require('../src/main/app/ghost-mode.ts');
const { DesktopPetWindowController } = require('../src/main/app/desktop-pet-window.ts');
Module._load = originalLoad;

async function until(predicate) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('condition did not settle');
}

function fixture(t) {
  windows.length = 0;
  registeredShortcuts.clear();
  unavailableShortcuts.clear();
  createCalls = 0;
  latestChat = async () => ({ chat_id: 'chat-a' });
  createChatImpl = async () => ({ chat_id: `new-${++createCalls}` });
  let userId = 'user-a';
  let runtimeUrl = 'http://127.0.0.1:7000';
  let workspaceGate = null;
  const listeners = new Set();
  const values = new Map([['ghostModeShortcut', 'CommandOrControl+Shift+Space']]);
  const workspaceRequests = [];
  const store = { get: (key) => values.get(key), set: (key, value) => values.set(key, value) };
  const orchestrator = {
      getAuthenticatedUserId: () => userId,
      onAuthenticatedUserChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
      addAuxiliaryWindow() {},
      ensureBackgroundLocalWorkspace: async (...args) => {
        workspaceRequests.push(args);
        assert.ok(userId, 'must not bootstrap a workspace after logout');
        const owner = userId;
        if (workspaceGate) await workspaceGate;
        return { workspaceId: `workspace-${owner}`, runtimeUrl };
      },
    };
  const surface = new DesktopPetWindowController(store, orchestrator, () => null, () => {});
  surface.start();
  const controller = new GhostModeController(
    store,
    orchestrator,
    () => {},
    surface,
  );
  controller.start();
  t.after(() => { controller.dispose(); surface.dispose(); });
  return {
    controller,
    surface,
    workspaceRequests,
    pressShortcut: (accelerator = 'CommandOrControl+Shift+Space') => {
      const callback = registeredShortcuts.get(accelerator);
      assert.ok(callback, `${accelerator} must be registered`);
      callback();
    },
    // Holds the workspace refresh open, which is the only wait when reopening a chat.
    setWorkspaceGate: (next) => { workspaceGate = next; },
    setRuntimeUrl: (next) => { runtimeUrl = next; },
    setUser: (next) => { userId = next; for (const listener of listeners) listener(next); },
    ready: async () => {
      controller.invoke();
      await until(() => controller.getSnapshot().status === 'ready');
      await new Promise((resolve) => setImmediate(resolve));
      return windows.at(-1);
    },
  };
}

for (const mode of ['always', 'shortcut', 'standalone']) {
  test(`global shortcut toggles Pet and retains the current chat in ${mode} mode`, async (t) => {
    const f = fixture(t);
    const host = windows[0];
    f.surface.setVisibleFromRenderer(host.webContents, mode !== 'standalone', mode);
    f.pressShortcut();
    await until(() => f.controller.getSnapshot().status === 'ready');
    await new Promise((resolve) => setImmediate(resolve));
    f.controller.selectChatFromRenderer(host.webContents, { chatId: 'selected-chat' });
    f.pressShortcut();
    assert.equal(f.surface.getPanelFromRenderer(host.webContents), null);
    assert.equal(host.isVisible(), mode === 'always');
    f.pressShortcut();
    await until(() => f.controller.getSnapshot().invocation?.chatId === 'selected-chat');
    assert.equal(f.surface.getPanelFromRenderer(host.webContents), 'conversation');
    assert.equal(host.isVisible(), true);
    assert.equal(createCalls, 0);
  });
}

test('global shortcut cancels an opening chat and its late lookup cannot reopen Pet', async (t) => {
  const f = fixture(t);
  const lookup = deferred();
  let entered = false;
  latestChat = () => { entered = true; return lookup.promise; };
  f.pressShortcut();
  await until(() => entered);
  const host = windows[0];
  f.pressShortcut();
  const shows = host.shows;
  lookup.resolve({ chat_id: 'late-chat' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(host.isVisible(), false);
  assert.equal(f.surface.getPanelFromRenderer(host.webContents), null);
  assert.equal(host.shows, shows);
  latestChat = async () => ({ chat_id: 'chat-a' });
  f.pressShortcut();
  await until(() => f.controller.getSnapshot().status === 'ready');
  assert.equal(host.isVisible(), true);
});

for (const panel of ['chat', 'notifications', 'catch-up']) {
  test(`global shortcut dismisses the ${panel} panel without opening another chat`, async (t) => {
    const f = fixture(t);
    const host = windows[0];
    f.surface.setVisibleFromRenderer(host.webContents, true);
    f.surface.setPanelFromRenderer(host.webContents, panel);
    f.pressShortcut();
    assert.equal(f.surface.getPanelFromRenderer(host.webContents), null);
    assert.equal(host.isVisible(), true);
    assert.equal(f.workspaceRequests.length, 0);
    assert.equal(createCalls, 0);
  });
}

for (const platform of ['darwin', 'win32', 'linux']) {
  for (const panel of ['chat', 'notifications', 'catch-up', 'app-shot']) {
    test(`${platform} shortcut refocuses the unfocused ${panel} panel without replacing it`, (t) => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: platform });
      try {
        const f = fixture(t);
        const host = windows[0];
        f.surface.setVisibleFromRenderer(host.webContents, true);
        f.surface.setPanelFromRenderer(host.webContents, panel);
        host.focused = false;
        const bounds = host.getBounds();
        const messages = host.messages.length;
        const previousRaises = host.raises;
        f.pressShortcut();
        assert.equal(f.surface.getPanelFromRenderer(host.webContents), panel);
        assert.equal(host.isVisible(), true);
        assert.equal(host.isFocused(), true);
        assert.deepEqual(host.getBounds(), bounds);
        assert.equal(host.messages.length, messages, 'refocusing does not reset the renderer panel or draft');
        assert.equal(f.workspaceRequests.length, 0);
        assert.equal(createCalls, 0);
        assert.equal(windows.length, 1);
        if (platform === 'win32') assert.equal(host.raises, previousRaises + 1);
        f.pressShortcut();
        assert.equal(f.surface.getPanelFromRenderer(host.webContents), null, 'a focused panel still toggles closed');
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform);
      }
    });
  }
}

test('shortcut refocuses an unfocused conversation without replacing its invocation or selected chat', async (t) => {
  const f = fixture(t);
  const host = await f.ready();
  f.controller.selectChatFromRenderer(host.webContents, { chatId: 'selected-chat' });
  const snapshot = f.controller.getSnapshot();
  const bounds = host.getBounds();
  const messages = host.messages.length;
  host.focused = false;
  f.pressShortcut();
  assert.equal(f.surface.getPanelFromRenderer(host.webContents), 'conversation');
  assert.equal(host.isVisible(), true);
  assert.equal(host.isFocused(), true);
  assert.equal(f.controller.getSnapshot(), snapshot);
  assert.deepEqual(host.getBounds(), bounds);
  assert.equal(host.messages.length, messages);
  assert.equal(f.workspaceRequests.length, 1);
  assert.equal(createCalls, 0);
  f.pressShortcut();
  assert.equal(host.isVisible(), false);
  f.pressShortcut();
  await until(() => f.controller.getSnapshot().invocation?.chatId === 'selected-chat');
});

test('shortcut cancels an unfocused loading conversation rather than refocusing pending work', async (t) => {
  const f = fixture(t);
  const lookup = deferred();
  let entered = false;
  latestChat = () => { entered = true; return lookup.promise; };
  f.pressShortcut();
  await until(() => entered);
  const host = windows[0];
  host.focused = false;
  f.pressShortcut();
  assert.equal(f.surface.getPanelFromRenderer(host.webContents), null);
  assert.equal(host.isVisible(), false);
  const shows = host.shows;
  lookup.resolve({ chat_id: 'late-chat' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.shows, shows, 'a late lookup cannot reopen the cancelled chat');
  assert.equal(createCalls, 0);
});

test('shortcut rebinding persists only successful registrations and retains the old toggle on conflict', async (t) => {
  const f = fixture(t);
  const next = 'Control+Shift+Y';
  assert.deepEqual(f.controller.setShortcut(next), { accelerator: next, registered: true, error: null });
  assert.equal(registeredShortcuts.has('CommandOrControl+Shift+Space'), false);
  unavailableShortcuts.add('Control+Shift+X');
  const conflict = f.controller.setShortcut('Control+Shift+X');
  assert.equal(conflict.accelerator, next);
  assert.equal(conflict.registered, true);
  assert.match(conflict.error, /unavailable/);
  f.pressShortcut(next);
  await until(() => f.controller.getSnapshot().status === 'ready');
  await new Promise((resolve) => setImmediate(resolve));
  f.pressShortcut(next);
  assert.equal(windows[0].isVisible(), false);
});

test('no-project selection prepares Pet storage without opening a panel or creating a chat', async (t) => {
  const f = fixture(t);
  assert.equal(typeof f.controller.ensureNoProjectWorkspace, 'function');
  const session = await f.controller.ensureNoProjectWorkspace();
  assert.equal(session.workspaceId, 'workspace-user-a');
  assert.deepEqual(f.workspaceRequests[0], ['/test/cairnly/ghost-workspace', 'No project', { isProjectless: true }]);
  assert.equal(createCalls, 0);
  assert.equal(windows.length, 1, 'only the hidden companion host exists');
  assert.equal(windows[0].isVisible(), false);
  f.setUser(null);
  await assert.rejects(() => f.controller.ensureNoProjectWorkspace(), /still starting/);
});

test('shortcut reopens the history chat selected by the user', async (t) => {
  const f = fixture(t);
  const win = await f.ready();
  assert.equal(f.controller.selectChatFromRenderer(win.webContents, { chatId: 'chat-b' }), true);
  f.controller.hide();
  const invocationId = f.controller.getSnapshot().invocation.invocationId;
  f.controller.invoke();
  await until(() => f.controller.getSnapshot().invocation?.invocationId !== invocationId);
  assert.equal(f.controller.getSnapshot().invocation.chatId, 'chat-b');
  assert.equal(createCalls, 0);
});

test('pet opens the existing Ghost composer and never allocates another chat', async (t) => {
  const f = fixture(t);
  const target = await f.controller.openFromPet('chat');
  assert.equal(target.chatId, 'chat-a');
  assert.equal(target.userId, 'user-a');
  assert.equal(windows.at(-1).isVisible(), true);
  f.setUser(null);
  assert.equal(createCalls, 0);
  assert.equal(await f.controller.openFromPet('chat'), null);
});

test('opening full chat expands the mascot host without creating or focusing a second native window', async (t) => {
  const f = fixture(t);
  const host = windows[0];
  f.surface.setVisibleFromRenderer(host.webContents, true);
  const invocation = await f.controller.openFromPet();
  assert.equal(invocation.chatId, 'chat-a');
  assert.equal(windows.length, 1, 'Pet and conversation must share the same native window');
  assert.equal(host.isVisible(), true);
  assert.ok(host.getBounds().height > 500, 'the expanded host has space for mascot and chat');
  assert.equal(f.controller.claimSubmissionFromRenderer({}, 'foreign'), false);
});

test('disabling the mascot preserves the same open chat window and dismissing it hides the standalone host', async (t) => {
  const f = fixture(t);
  const host = windows[0];
  f.surface.setVisibleFromRenderer(host.webContents, true);
  await f.controller.openFromPet();
  f.surface.setVisibleFromRenderer(host.webContents, false);
  assert.equal(host.isVisible(), true, 'turning off the mascot must not hide the conversation');
  assert.equal(windows.length, 1);
  assert.equal(f.controller.getSnapshot().invocation.chatId, 'chat-a');
  f.controller.hide();
  assert.equal(host.isVisible(), false);
});

test('resetting position keeps the expanded conversation within the display', async (t) => {
  const f = fixture(t);
  const host = windows[0];
  f.surface.setVisibleFromRenderer(host.webContents, true);
  await f.controller.openFromPet();
  assert.equal(f.surface.resetPositionFromRenderer(host.webContents), true);
  const bounds = host.getBounds();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 1920);
  assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 1080);
  assert.equal(f.surface.getPanelFromRenderer(host.webContents), 'conversation');
});

test('a reloaded renderer can query the active panel but a foreign or stale renderer cannot', async (t) => {
  const f = fixture(t);
  const host = windows[0];
  await f.controller.openFromPet();
  assert.equal(f.surface.getPanelFromRenderer(host.webContents), 'conversation');
  assert.equal(f.surface.getPanelFromRenderer({}), null);
  f.surface.setPanelFromRenderer(host.webContents, 'notifications');
  assert.equal(f.surface.getPanelFromRenderer(host.webContents), 'notifications');
  f.setUser('user-b');
  assert.equal(f.surface.getPanelFromRenderer(host.webContents), null);
  assert.equal(f.surface.getPanelFromRenderer(windows.at(-1).webContents), null);
});

test('external blur collapses the chat back to the mascot without hiding the companion', async (t) => {
  const f = fixture(t);
  const host = windows[0];
  f.surface.setVisibleFromRenderer(host.webContents, true);
  await f.controller.openFromPet();
  assert.ok(host.getBounds().height > 500, 'the chat opens in the host before losing focus');
  host.focused = false;
  host.emit('blur');
  assert.equal(host.isVisible(), true);
  assert.equal(host.getBounds().width, 180);
  assert.equal(host.getBounds().height, 176);
  assert.equal(f.controller.getSnapshot().invocation.chatId, 'chat-a');
});

test('pet Catch up opens the existing surface with an explicit view and ordinary chat resets it', async (t) => {
  const f = fixture(t);
  await f.controller.openFromPet('catch-up');
  assert.equal(f.controller.getSnapshot().view, 'catch-up');
  await f.controller.openFromPet('chat');
  assert.equal(f.controller.getSnapshot().view, 'chat');
  assert.equal(createCalls, 0);
});

test('a pet prompt creates one chat and can be claimed only once by its authenticated composer', async (t) => {
  const f = fixture(t);
  assert.equal(await f.controller.submitFromPet('   '), null);
  assert.equal(createCalls, 0);
  const invocation = await f.controller.submitFromPet('Hello from the compact input');
  const win = windows.at(-1);
  assert.equal(createCalls, 1);
  assert.equal(invocation.initialSubmission.text, 'Hello from the compact input');
  const id = invocation.initialSubmission.id;
  assert.equal(f.controller.claimSubmissionFromRenderer({}, id), false);
  assert.equal(f.controller.claimSubmissionFromRenderer(win.webContents, 'wrong'), false);
  assert.equal(f.controller.claimSubmissionFromRenderer(win.webContents, id), true);
  assert.equal(f.controller.claimSubmissionFromRenderer(win.webContents, id), false);
  await f.controller.openFromPet();
  assert.equal(f.controller.getSnapshot().invocation.initialSubmission, undefined);
  assert.equal(createCalls, 1);
  f.setUser(null);
  assert.equal(await f.controller.submitFromPet('No account'), null);
});

test('a failed compact handoff returns to compact input but a cancelled handoff stays dismissed', async (t) => {
  const f = fixture(t);
  const host = windows[0];
  f.surface.setVisibleFromRenderer(host.webContents, true);
  f.surface.setPanelFromRenderer(host.webContents, 'chat');
  createChatImpl = async () => { throw new Error('Runtime unavailable'); };
  assert.equal(await f.controller.submitFromPet('Keep my question'), null);
  assert.equal(f.surface.getPanelFromRenderer(host.webContents), 'chat');

  const delayed = deferred();
  createChatImpl = () => delayed.promise;
  const pending = f.controller.submitFromPet('Still keep my question');
  await until(() => f.surface.getPanelFromRenderer(host.webContents) === 'conversation');
  f.controller.hide();
  delayed.resolve({ chat_id: 'late-chat' });
  assert.equal(await pending, null);
  assert.equal(f.surface.getPanelFromRenderer(host.webContents), null);
});

test('Pet transfers attachment-only prompts to the standard composer and rejects malformed or oversized handoffs', async (t) => {
  const f = fixture(t);
  const file = { name: 'context.txt', type: 'text/plain', bytes: new Uint8Array([65, 66]) };
  const invocation = await f.controller.submitFromPet({ text: '', attachments: [file] });
  assert.ok(invocation, 'attachment-only prompt must open a chat');
  assert.deepEqual(invocation.initialSubmission.attachments, [file]);
  assert.equal(createCalls, 1);
  assert.equal(await f.controller.submitFromPet({ text: 'x', attachments: [{ ...file, bytes: 'secret-path' }] }), null);
  assert.equal(await f.controller.submitFromPet({ text: 'x', attachments: [{ ...file, bytes: new Uint8Array(21 * 1024 * 1024) }] }), null);
  assert.equal(createCalls, 1);
  assert.equal(f.controller.claimSubmissionFromRenderer(windows.at(-1).webContents, invocation.initialSubmission.id), true);
  assert.equal(f.controller.getSnapshot().invocation.initialSubmission, undefined, 'claimed bytes are not retained or replayed');
});

test('a claim during reopen cannot be revived by the later ready snapshot', async (t) => {
  const f = fixture(t);
  await f.controller.submitFromPet('Send once');
  const win = windows.at(-1);
  let claims = 0;
  win.webContents.send = (_channel, snapshot) => {
    if (snapshot?.status === 'ready' && snapshot.invocation.initialSubmission
      && f.controller.claimSubmissionFromRenderer(win.webContents, snapshot.invocation.initialSubmission.id)) claims++;
  };
  await f.controller.openFromPet();
  assert.equal(claims, 1);
});

test('selecting history never transfers an unsubmitted pet prompt to another chat', async (t) => {
  const f = fixture(t);
  await f.controller.submitFromPet('This belongs only to the new chat');
  f.controller.selectChatFromRenderer(windows.at(-1).webContents, { chatId: 'older-chat' });
  await f.controller.openFromPet();
  assert.equal(f.controller.getSnapshot().invocation.chatId, 'older-chat');
  assert.equal(f.controller.getSnapshot().invocation.initialSubmission, undefined);
});

test('history selection during the early reveal also cancels the transferred prompt', async (t) => {
  const f = fixture(t);
  await f.controller.submitFromPet('This belongs to the new chat');
  const win = windows.at(-1);
  win.webContents.send = (_channel, snapshot) => {
    if (snapshot?.status === 'ready') f.controller.selectChatFromRenderer(win.webContents, { chatId: 'older-chat' });
  };
  await f.controller.openFromPet();
  assert.equal(f.controller.getSnapshot().invocation.chatId, 'older-chat');
  assert.equal(f.controller.getSnapshot().invocation.initialSubmission, undefined);
});

test('the single host clamps chat size and restores standalone bounds without a second window', async (t) => {
  const f = fixture(t);
  const host = windows[0];
  const moveTo = (x, y) => {
    const { x: fromX, y: fromY } = host.getBounds();
    f.surface.moveByFromRenderer(host.webContents, { x: x - fromX, y: y - fromY });
  };
  f.surface.setVisibleFromRenderer(host.webContents, true);
  moveTo(1200, 850);
  await f.controller.openFromPet();
  assert.deepEqual(host.getBounds(), { x: 910, y: 404, width: 760, height: 676 });
  f.controller.resizeFromRenderer(host.webContents, { width: 850, height: 776 });
  assert.deepEqual(host.getBounds(), { x: 910, y: 304, width: 850, height: 776 });
  f.surface.setVisibleFromRenderer(host.webContents, false);
  assert.deepEqual(host.getBounds(), { x: 910, y: 480, width: 850, height: 600 });
  moveTo(100, 120);
  f.controller.hide();
  await f.controller.openFromPet();
  assert.deepEqual(host.getBounds(), { x: 100, y: 120, width: 850, height: 600 });
  assert.equal(windows.length, 1);
});

test('switching panels cancels an opening chat so its late result cannot replace notifications', async (t) => {
  const f = fixture(t);
  const host = windows[0];
  f.surface.setVisibleFromRenderer(host.webContents, true);
  const lookup = deferred();
  let entered = false;
  latestChat = () => { entered = true; return lookup.promise; };
  const opening = f.controller.openFromPet();
  await until(() => entered);
  f.surface.setPanelFromRenderer(host.webContents, 'notifications');
  lookup.resolve({ chat_id: 'late-chat' });
  assert.equal(await opening, null);
  assert.equal(f.surface.getPanelFromRenderer(host.webContents), 'notifications');
  assert.equal(host.getBounds().width, 420);
  assert.equal(windows.length, 1);
});

test('Ghost is an auxiliary overlay and cannot enter native fullscreen', async (t) => {
  const f = fixture(t);
  const win = await f.ready();
  assert.equal(win.options.fullscreenable, false,
    'fullscreen-primary behavior makes a borderless Ghost panel crash AppKit above fullscreen Cairnly');
});

for (const dismiss of ['hide', 'blur', 'continue']) {
  test(`a late workspace refresh cannot reopen Ghost after ${dismiss}`, async (t) => {
    const f = fixture(t);
    const win = await f.ready();
    f.controller.hide();
    const refresh = deferred();
    f.setWorkspaceGate(refresh.promise);
    f.controller.invoke();
    await until(() => win.isVisible());
    if (dismiss === 'blur') win.emit('blur');
    else if (dismiss === 'continue') f.controller.continueInDesktopFromRenderer(win.webContents, () => {});
    else f.controller.hide();
    const shows = win.shows;
    refresh.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(win.isVisible(), false);
    assert.equal(win.shows, shows);
  });
}

test('logout destroys cached Ghost transcript and cannot reuse it on the next login', async (t) => {
  const f = fixture(t);
  const win = await f.ready();
  f.setUser(null);
  assert.equal(win.isDestroyed(), true);
  assert.equal(f.controller.getSnapshot().status, 'idle');
  f.setUser('user-b');
  latestChat = async () => ({ chat_id: 'chat-for-b' });
  await f.ready();
  assert.equal(f.controller.getSnapshot().invocation.chatId, 'chat-for-b');
  assert.equal(f.controller.getSnapshot().invocation.userId, 'user-b');
});

test('account switch while the chat lookup is pending cannot publish the old session', async (t) => {
  const f = fixture(t);
  const lookup = deferred();
  let entered = false;
  latestChat = () => { entered = true; return lookup.promise; };
  f.controller.invoke();
  await until(() => entered && windows.at(-1)?.isVisible());
  const win = windows.at(-1);
  f.setUser('user-b');
  lookup.resolve({ chat_id: 'stale-chat' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(win.isDestroyed(), true);
  assert.equal(f.controller.getSnapshot().status, 'idle');
  assert.equal(createCalls, 0);
});

test('reinvocation refreshes the runtime endpoint without creating another chat', async (t) => {
  const f = fixture(t);
  await f.ready();
  f.controller.hide();
  f.setRuntimeUrl('http://127.0.0.1:8000');
  f.controller.invoke();
  await until(() => f.controller.getSnapshot().invocation?.runtimeUrl === 'http://127.0.0.1:8000');
  assert.equal(f.controller.getSnapshot().invocation.chatId, 'chat-a');
  assert.equal(createCalls, 0);
});

test('logout during chat lookup prevents subsequent creation', async (t) => {
  const f = fixture(t);
  const lookup = deferred();
  let entered = false;
  latestChat = () => { entered = true; return lookup.promise; };
  f.controller.invoke();
  await until(() => entered);
  f.setUser(null);
  lookup.resolve(null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(createCalls, 0);
  assert.equal(f.controller.getSnapshot().status, 'idle');
});

test('a cancelled old chat creation cannot replace a new account invocation', async (t) => {
  const f = fixture(t);
  const creation = deferred();
  let entered = false;
  createChatImpl = () => { entered = true; return creation.promise; };
  f.controller.createFreshChat();
  await until(() => entered);
  f.setUser('user-b');
  latestChat = async () => ({ chat_id: 'b-chat' });
  await f.ready();
  creation.resolve({ chat_id: 'stale-chat' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.controller.getSnapshot().invocation.chatId, 'b-chat');
  assert.equal(f.controller.getSnapshot().invocation.userId, 'user-b');
});

test('repeated invocations coalesce and only explicit New chat creates another chat', async (t) => {
  const f = fixture(t);
  const lookup = deferred();
  latestChat = () => lookup.promise;
  f.controller.invoke();
  f.controller.invoke();
  f.controller.createFreshChat();
  lookup.resolve({ chat_id: 'chat-a' });
  await until(() => f.controller.getSnapshot().status === 'ready');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(createCalls, 0);
  f.controller.createFreshChat();
  await until(() => f.controller.getSnapshot().invocation?.chatId === 'new-1');
  assert.equal(createCalls, 1);
});

test('shortcut-only Pet stays hidden until invoked and hides the mascot with the chat on blur', async (t) => {
  const f = fixture(t);
  const host = windows[0];
  assert.equal(f.surface.setVisibleFromRenderer(host.webContents, true, 'shortcut'), true);
  assert.equal(host.isVisible(), false);
  const win = await f.ready();
  assert.equal(win, host);
  assert.equal(win.isVisible(), true);
  assert.equal(win.bounds.height, 676, 'shortcut mode retains the mascot above the chat');
  win.emit('blur');
  assert.equal(win.isVisible(), false);
  assert.equal(f.surface.getPanelFromRenderer(win.webContents), null);
  await f.ready();
  assert.equal(win.isVisible(), true, 'later shortcuts can reopen the same chat');
  assert.equal(createCalls, 0);
  f.controller.hide();
  assert.equal(win.isVisible(), false);
});

test('always-show leaves the mascot visible when the chat loses focus', async (t) => {
  const f = fixture(t);
  f.surface.setVisibleFromRenderer(windows[0].webContents, true, 'always');
  const win = await f.ready();
  win.emit('blur');
  assert.equal(win.isVisible(), true);
  assert.equal(f.surface.getPanelFromRenderer(win.webContents), null);
  assert.equal(win.bounds.height, 176);
});

test('a ready local user is required before chat bootstrap', async (t) => {
  const f = fixture(t);
  f.setUser(null);
  f.controller.invoke();
  await until(() => f.controller.getSnapshot().status === 'error');
  assert.match(f.controller.getSnapshot().message, /still starting/);
  assert.equal(f.workspaceRequests.length, 0);
  assert.equal(createCalls, 0);
});

test('dispose cancels pending work and permanently rejects later invocations', async (t) => {
  const f = fixture(t);
  const lookup = deferred();
  let entered = false;
  latestChat = () => { entered = true; return lookup.promise; };
  f.controller.invoke();
  await until(() => entered && windows.at(-1)?.isVisible());
  const win = windows.at(-1);

  f.controller.dispose();
  assert.equal(win.isDestroyed(), true);
  f.controller.invoke();
  lookup.resolve({ chat_id: 'late-chat' });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(windows.length, 1);
  assert.equal(f.controller.getSnapshot().status, 'idle');
});
