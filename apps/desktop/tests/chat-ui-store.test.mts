import assert from 'node:assert/strict';
import test, { after } from 'node:test';

type StorageMock = Storage & {
  dump: () => Record<string, string>;
  resetWrites: () => void;
  writes: () => number;
};

function createStorageMock(): StorageMock {
  const values = new Map<string, string>();
  let writeCount = 0;
  return {
    get length() {
      return values.size;
    },
    clear() {
      values.clear();
    },
    getItem(key: string) {
      return values.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(values.keys())[index] ?? null;
    },
    removeItem(key: string) {
      values.delete(key);
    },
    setItem(key: string, value: string) {
      writeCount += 1;
      values.set(key, value);
    },
    dump() {
      return Object.fromEntries(values);
    },
    resetWrites() {
      writeCount = 0;
    },
    writes() {
      return writeCount;
    },
  };
}

const storage = createStorageMock();

Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: storage,
});

const {
  createBufferedJsonPersistStorage,
  flushChatUiPersistence,
  MAX_COMPOSER_DRAFTS,
  migrateChatUiStateForStorage,
  normalizeComposerDrafts,
  registerChatUiDraftLifecycle,
  useChatUiStore,
} = await import('../src/renderer/src/chat-dock/chat-ui-store.ts');
const { bindPaneStatesToDock } = await import('../src/renderer/src/chat-dock/conversation-pane-state-store.ts');

function resetStore() {
  useChatUiStore.persist.clearStorage();
  useChatUiStore.setState({
    chatDockLayout: null,
    panes: {},
    chatSidePanels: {},
    composerDrafts: {},
  });
  flushChatUiPersistence();
  storage.resetWrites();
}

after(() => useChatUiStore.persist.clearStorage());

test('composer drafts are scoped by workspace and chat', () => {
  resetStore();

  const store = useChatUiStore.getState();
  store.setComposerDraft('workspace-1', 'chat-a', 'draft for A');
  store.setComposerDraft('workspace-1', 'chat-b', 'draft for B');
  store.setComposerDraft('workspace-2', 'chat-a', 'other workspace');

  assert.equal(store.getComposerDraft('workspace-1', 'chat-a'), 'draft for A');
  assert.equal(store.getComposerDraft('workspace-1', 'chat-b'), 'draft for B');
  assert.equal(store.getComposerDraft('workspace-2', 'chat-a'), 'other workspace');

  store.clearComposerDraft('workspace-1', 'chat-a');
  assert.equal(store.getComposerDraft('workspace-1', 'chat-a'), '');
  assert.equal(store.getComposerDraft('workspace-1', 'chat-b'), 'draft for B');
});

test('composer keystrokes stay in memory and coalesce into one persisted snapshot', () => {
  resetStore();
  const store = useChatUiStore.getState();

  store.setComposerDraft('workspace-1', 'chat-a', 'h');
  store.setComposerDraft('workspace-1', 'chat-a', 'he');
  store.setComposerDraft('workspace-1', 'chat-a', 'hello');

  assert.equal(store.getComposerDraft('workspace-1', 'chat-a'), 'hello');
  assert.equal(storage.writes(), 0);

  flushChatUiPersistence();

  assert.equal(storage.writes(), 1);
  const persisted = JSON.parse(storage.getItem('cairnly:renderer:chat-ui:v1') ?? '{}') as {
    state?: { composerDrafts?: Record<string, string> };
  };
  assert.equal(
    persisted.state?.composerDrafts?.[JSON.stringify(['workspace-1', 'chat-a'])],
    'hello',
  );
});

test('draft lifecycle flushes run before the storage write so debounced drafts are captured', () => {
  resetStore();

  // Simulates the composer pushing text still inside its serialize-debounce
  // window when an unload/hide flush fires.
  const unregister = registerChatUiDraftLifecycle(
    'workspace-1',
    'chat-a',
    () => {
      useChatUiStore.getState().setComposerDraft('workspace-1', 'chat-a', 'still in debounce');
    },
    () => {},
  );
  try {
    flushChatUiPersistence();
  } finally {
    unregister();
  }

  assert.equal(storage.writes(), 1);
  const persisted = JSON.parse(storage.getItem('cairnly:renderer:chat-ui:v1') ?? '{}') as {
    state?: { composerDrafts?: Record<string, string> };
  };
  assert.equal(
    persisted.state?.composerDrafts?.[JSON.stringify(['workspace-1', 'chat-a'])],
    'still in debounce',
  );
});

test('chat deletion discards pending draft writes before removing state', () => {
  resetStore();
  let active = true;
  const unregister = registerChatUiDraftLifecycle(
    'workspace-1',
    'chat-a',
    () => {
      if (active) {
        useChatUiStore.getState().setComposerDraft('workspace-1', 'chat-a', 'late write');
      }
    },
    () => {
      active = false;
    },
  );

  try {
    useChatUiStore.getState().setComposerDraft('workspace-1', 'chat-a', 'pending');
    useChatUiStore.getState().removeChatScopedUiState('workspace-1', 'chat-a');
    flushChatUiPersistence();

    assert.equal(active, false);
    assert.equal(useChatUiStore.getState().getComposerDraft('workspace-1', 'chat-a'), '');
  } finally {
    unregister();
  }
});

test('workspace deletion discards only draft writers from that workspace', () => {
  resetStore();
  let workspaceOneActive = true;
  const unregisterOne = registerChatUiDraftLifecycle(
    'workspace-1',
    'chat-a',
    () => {
      if (workspaceOneActive) {
        useChatUiStore.getState().setComposerDraft('workspace-1', 'chat-a', 'late write');
      }
    },
    () => {
      workspaceOneActive = false;
    },
  );
  const unregisterTwo = registerChatUiDraftLifecycle(
    'workspace-2',
    'chat-b',
    () => {
      useChatUiStore.getState().setComposerDraft('workspace-2', 'chat-b', 'still active');
    },
    () => {},
  );

  try {
    useChatUiStore.getState().removeWorkspaceScopedUiState('workspace-1');
    flushChatUiPersistence();

    assert.equal(workspaceOneActive, false);
    assert.equal(useChatUiStore.getState().getComposerDraft('workspace-1', 'chat-a'), '');
    assert.equal(
      useChatUiStore.getState().getComposerDraft('workspace-2', 'chat-b'),
      'still active',
    );
  } finally {
    unregisterOne();
    unregisterTwo();
  }
});

test('buffered persistence periodically writes only the latest pending state', async () => {
  const isolatedStorage = createStorageMock();
  const buffered = createBufferedJsonPersistStorage<{ value: number }>(() => isolatedStorage, 5);

  buffered.setItem('state', { state: { value: 1 }, version: 1 });
  buffered.setItem('state', { state: { value: 2 }, version: 1 });
  assert.equal(isolatedStorage.writes(), 0);

  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(isolatedStorage.writes(), 1);
  assert.deepEqual(JSON.parse(isolatedStorage.getItem('state') ?? '{}'), {
    state: { value: 2 },
    version: 1,
  });
  buffered.cancelPending();
});

test('buffered persistence defers the storage write to idle time', async () => {
  const idleCallbacks = new Map<number, () => void>();
  let nextIdleHandle = 1;
  let cancelled = 0;
  (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback = (cb: () => void) => {
    const handle = nextIdleHandle;
    nextIdleHandle += 1;
    idleCallbacks.set(handle, cb);
    return handle;
  };
  (globalThis as { cancelIdleCallback?: unknown }).cancelIdleCallback = (handle: number) => {
    if (idleCallbacks.delete(handle)) cancelled += 1;
  };

  try {
    const isolatedStorage = createStorageMock();
    const buffered = createBufferedJsonPersistStorage<{ value: number }>(() => isolatedStorage, 5);

    // The coalescing interval elapses, but the write waits for idle time so
    // it cannot land mid-interaction.
    buffered.setItem('state', { state: { value: 1 }, version: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(isolatedStorage.writes(), 0);
    assert.equal(idleCallbacks.size, 1);

    const [firstHandle, runIdle] = idleCallbacks.entries().next().value as [number, () => void];
    idleCallbacks.delete(firstHandle);
    runIdle();
    assert.equal(isolatedStorage.writes(), 1);

    // An explicit flush while an idle write is queued cancels it and writes
    // exactly once, immediately.
    buffered.setItem('state', { state: { value: 2 }, version: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(idleCallbacks.size, 1);
    buffered.flush();
    assert.equal(isolatedStorage.writes(), 2);
    assert.equal(cancelled, 1);
    assert.deepEqual(JSON.parse(isolatedStorage.getItem('state') ?? '{}'), {
      state: { value: 2 },
      version: 1,
    });
  } finally {
    delete (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback;
    delete (globalThis as { cancelIdleCallback?: unknown }).cancelIdleCallback;
  }
});

test('composer draft normalization strips legacy metadata and keeps the newest cap', () => {
  const rawDrafts: Record<string, unknown> = {};
  for (let index = 0; index <= MAX_COMPOSER_DRAFTS; index += 1) {
    rawDrafts[`draft-${index}`] = {
      text: `draft ${index}`,
      ignoredLegacyMetadata: index,
    };
  }
  rawDrafts.invalid = { text: '' };

  const normalized = normalizeComposerDrafts(rawDrafts);

  assert.equal(Object.keys(normalized).length, MAX_COMPOSER_DRAFTS);
  assert.equal(normalized.invalid, undefined);
  assert.equal(normalized['draft-0'], 'draft 0');
  assert.equal(normalized['draft-100'], undefined);
});

test('composer draft writes retain only the newest entries', () => {
  resetStore();
  const store = useChatUiStore.getState();

  for (let index = 0; index <= MAX_COMPOSER_DRAFTS; index += 1) {
    store.setComposerDraft('workspace-1', `chat-${index}`, `draft ${index}`);
  }

  const state = useChatUiStore.getState();
  assert.equal(Object.keys(state.composerDrafts).length, MAX_COMPOSER_DRAFTS);
  assert.equal(state.getComposerDraft('workspace-1', 'chat-0'), '');
  assert.equal(state.getComposerDraft('workspace-1', `chat-${MAX_COMPOSER_DRAFTS}`), `draft ${MAX_COMPOSER_DRAFTS}`);
});

test('editing an old draft refreshes its metadata-free retention order', () => {
  resetStore();
  const store = useChatUiStore.getState();

  for (let index = 0; index < MAX_COMPOSER_DRAFTS; index += 1) {
    store.setComposerDraft('workspace-1', `chat-${index}`, `draft ${index}`);
  }
  store.setComposerDraft('workspace-1', 'chat-0', 'recently edited');
  store.setComposerDraft('workspace-1', `chat-${MAX_COMPOSER_DRAFTS}`, 'new draft');

  const state = useChatUiStore.getState();
  assert.equal(Object.keys(state.composerDrafts).length, MAX_COMPOSER_DRAFTS);
  assert.equal(state.getComposerDraft('workspace-1', 'chat-0'), 'recently edited');
  assert.equal(state.getComposerDraft('workspace-1', 'chat-1'), '');
  assert.equal(
    state.getComposerDraft('workspace-1', `chat-${MAX_COMPOSER_DRAFTS}`),
    'new draft',
  );
});

test('removing chat-scoped UI state clears only that chat', () => {
  resetStore();
  const store = useChatUiStore.getState();
  store.setComposerDraft('workspace-1', 'chat-a', 'draft for A');
  store.setComposerDraft('workspace-1', 'chat-b', 'draft for B');
  store.patchChatSidePanelState('workspace-1', 'chat-a', { activeTool: 'git' });
  store.patchChatSidePanelState('workspace-1', 'chat-b', { activeTool: 'terminal' });

  store.removeChatScopedUiState('workspace-1', 'chat-a');

  assert.equal(store.getComposerDraft('workspace-1', 'chat-a'), '');
  assert.equal(store.getComposerDraft('workspace-1', 'chat-b'), 'draft for B');
  assert.equal(store.getChatSidePanelState('workspace-1', 'chat-a'), null);
  assert.deepEqual(store.getChatSidePanelState('workspace-1', 'chat-b'), { activeTool: 'terminal' });
});

test('removing workspace-scoped UI state clears every chat in that workspace', () => {
  resetStore();
  const store = useChatUiStore.getState();
  store.setComposerDraft('workspace-1', 'chat-a', 'draft for A');
  store.setComposerDraft('workspace-1', 'chat-b', 'draft for B');
  store.setComposerDraft('workspace-2', 'chat-a', 'other workspace');
  store.patchChatSidePanelState('workspace-1', 'chat-a', { activeTool: 'git' });
  store.patchChatSidePanelState('workspace-2', 'chat-a', { activeTool: 'terminal' });

  store.removeWorkspaceScopedUiState('workspace-1');

  assert.equal(store.getComposerDraft('workspace-1', 'chat-a'), '');
  assert.equal(store.getComposerDraft('workspace-1', 'chat-b'), '');
  assert.equal(store.getComposerDraft('workspace-2', 'chat-a'), 'other workspace');
  assert.equal(store.getChatSidePanelState('workspace-1', 'chat-a'), null);
  assert.deepEqual(store.getChatSidePanelState('workspace-2', 'chat-a'), { activeTool: 'terminal' });
});

test('migration normalizes legacy string composer drafts', () => {
  const migrated = migrateChatUiStateForStorage({
    composerDrafts: {
      [JSON.stringify(['workspace-1', 'chat-a'])]: 'legacy draft',
    },
  }) as {
    composerDrafts: Record<string, string>;
  };

  assert.equal(
    migrated.composerDrafts[JSON.stringify(['workspace-1', 'chat-a'])],
    'legacy draft',
  );
});

test('hydration strips legacy composer draft metadata', async () => {
  resetStore();
  const key = JSON.stringify(['workspace-1', 'chat-a']);
  storage.setItem('cairnly:renderer:chat-ui:v1', JSON.stringify({
    version: 3,
    state: {
      chatDockLayout: null,
      panes: {},
      chatSidePanels: {},
      composerDrafts: { [key]: { text: 'legacy draft', updatedAt: 123 } },
    },
  }));

  await useChatUiStore.persist.rehydrate();

  assert.equal(useChatUiStore.getState().getComposerDraft('workspace-1', 'chat-a'), 'legacy draft');
  assert.equal(useChatUiStore.getState().composerDrafts[key], 'legacy draft');
});

test('chat side panel state is scoped by workspace and chat', () => {
  resetStore();

  const store = useChatUiStore.getState();
  store.patchChatSidePanelState('workspace-1', 'chat-a', {
    activeTool: 'git',
    browserUrl: 'http://localhost:3000',
    miniDockState: { panel: 'git' },
  });
  store.patchChatSidePanelState('workspace-1', 'chat-b', {
    activeTool: 'terminal',
    miniDockState: { panel: 'terminal' },
  });

  assert.deepEqual(useChatUiStore.getState().getChatSidePanelState('workspace-1', 'chat-a'), {
    activeTool: 'git',
    browserUrl: 'http://localhost:3000',
    miniDockState: { panel: 'git' },
  });
  assert.deepEqual(useChatUiStore.getState().getChatSidePanelState('workspace-1', 'chat-b'), {
    activeTool: 'terminal',
    miniDockState: { panel: 'terminal' },
  });
  assert.equal(useChatUiStore.getState().getChatSidePanelState('workspace-2', 'chat-a'), null);
});

test('pane chat replacement does not carry legacy pane side panel fields', () => {
  resetStore();

  const store = useChatUiStore.getState();
  store.setPaneState('pane-1', {
    workspaceId: 'workspace-1',
    chatId: 'chat-a',
    activeTool: 'git',
    browserUrl: 'http://localhost:3000',
    miniDockState: { panel: 'git' },
  });
  store.setPaneState('pane-1', {
    workspaceId: 'workspace-1',
    chatId: 'chat-b',
  });

  assert.deepEqual(useChatUiStore.getState().getPaneState('pane-1'), {
    workspaceId: 'workspace-1',
    chatId: 'chat-b',
  });
  assert.equal(useChatUiStore.getState().getChatSidePanelState('workspace-1', 'chat-b'), null);
});

test('migration copies legacy pane side panel state into chat scoped state', () => {
  const migrated = migrateChatUiStateForStorage({
    chatDockLayout: { panels: { 'old-side-by-side-pane': {} } },
    panes: {
      'pane-1': {
        workspaceId: 'workspace-1',
        chatId: 'chat-a',
        activeTool: 'git',
        browserUrl: 'http://localhost:3000',
        miniDockState: { panel: 'git' },
      },
      'pane-2': {
        workspaceId: 'workspace-1',
        chatId: 'chat-b',
        activeTool: 'terminal',
      },
    },
    chatSidePanels: {
      [JSON.stringify(['workspace-1', 'chat-b'])]: {
        browserUrl: 'http://localhost:4000',
      },
    },
  }) as {
    chatDockLayout: unknown;
    chatSidePanels: Record<string, unknown>;
  };

  assert.equal(migrated.chatDockLayout, null);
  assert.deepEqual(
    migrated.chatSidePanels[JSON.stringify(['workspace-1', 'chat-a'])],
    {
      activeTool: 'git',
      browserUrl: 'http://localhost:3000',
      miniDockState: { panel: 'git' },
    },
  );
  assert.deepEqual(
    migrated.chatSidePanels[JSON.stringify(['workspace-1', 'chat-b'])],
    {
      activeTool: 'terminal',
      browserUrl: 'http://localhost:4000',
    },
  );
});

test('migration retains task tabs while removing obsolete task sidebar views', () => {
  const background = JSON.stringify(['workspace-1', 'chat-a']);
  const subagent = JSON.stringify(['workspace-1', 'chat-b']);
  const memory = JSON.stringify(['workspace-2', 'chat-a']);
  const input = {
    chatSidePanels: {
      [background]: { activeTool: 'background', secondarySidebarView: 'background', fileTreeVisible: false, miniDockState: { panel: 'tool-background' } },
      [subagent]: { activeTool: 'subagent', secondarySidebarView: 'subagent', fileTreeWidth: 292 },
      [memory]: { activeTool: 'memory', secondarySidebarView: 'memory' },
    },
  };
  const migrated = migrateChatUiStateForStorage(input) as typeof input;
  assert.deepEqual(migrated.chatSidePanels[background], { ...input.chatSidePanels[background], secondarySidebarView: 'explorer' });
  assert.deepEqual(migrated.chatSidePanels[subagent], { ...input.chatSidePanels[subagent], secondarySidebarView: 'explorer' });
  assert.deepEqual(migrated.chatSidePanels[memory], input.chatSidePanels[memory]);
  assert.equal(input.chatSidePanels[background].secondarySidebarView, 'background');
});

test('migration orders timestamped legacy drafts so cap eviction drops the oldest', async () => {
  resetStore();
  const draftKey = (i: number) => JSON.stringify(['ws-legacy', `chat-${i}`]);
  // Real v3 records were persisted newest-first with authoritative timestamps.
  const legacy: Record<string, unknown> = {};
  for (let i = MAX_COMPOSER_DRAFTS; i >= 1; i -= 1) {
    legacy[draftKey(i)] = { text: `draft ${i}`, updatedAt: 1_000 + i };
  }
  storage.setItem('cairnly:renderer:chat-ui:v1', JSON.stringify({
    version: 3,
    state: { chatDockLayout: null, panes: {}, chatSidePanels: {}, composerDrafts: legacy },
  }));

  await useChatUiStore.persist.rehydrate();

  // Adding draft 101 must evict the OLDEST migrated draft, not the newest.
  useChatUiStore.getState().setComposerDraft('ws-legacy', 'chat-new', 'new draft');
  const drafts = useChatUiStore.getState().composerDrafts;
  assert.equal(Object.keys(drafts).length, MAX_COMPOSER_DRAFTS);
  assert.equal(drafts[draftKey(1)], undefined);
  assert.equal(drafts[draftKey(MAX_COMPOSER_DRAFTS)], `draft ${MAX_COMPOSER_DRAFTS}`);
  assert.equal(useChatUiStore.getState().getComposerDraft('ws-legacy', 'chat-new'), 'new draft');
});

test('pane states stay in memory: none is ever persisted', () => {
  resetStore();
  const store = useChatUiStore.getState();
  store.setPaneState('pane-1', { workspaceId: 'workspace-1', chatId: 'chat-a' });
  store.patchChatSidePanelState('workspace-1', 'chat-a', { activeTool: 'git' });
  flushChatUiPersistence();

  const persisted = JSON.parse(storage.getItem('cairnly:renderer:chat-ui:v1') ?? '{}') as {
    state?: Record<string, unknown>;
  };
  assert.equal(persisted.state?.panes, undefined);
  assert.deepEqual(persisted.state?.chatSidePanels, {
    [JSON.stringify(['workspace-1', 'chat-a'])]: { activeTool: 'git' },
  });
  assert.deepEqual(useChatUiStore.getState().getPaneState('pane-1'), {
    workspaceId: 'workspace-1',
    chatId: 'chat-a',
  });
});

test('hydration drops the pane states earlier versions stored', async () => {
  resetStore();
  const sidePanel = JSON.stringify(['workspace-1', 'chat-a']);
  storage.setItem('cairnly:renderer:chat-ui:v1', JSON.stringify({
    version: 4,
    state: {
      chatDockLayout: null,
      panes: {
        'pane-gone-1': { workspaceId: 'workspace-1', chatId: 'chat-a' },
        'pane-gone-2': { workspaceId: 'workspace-1', chatId: 'chat-b' },
      },
      chatSidePanels: { [sidePanel]: { activeTool: 'terminal' } },
      composerDrafts: {},
    },
  }));
  await useChatUiStore.persist.rehydrate();
  assert.deepEqual(useChatUiStore.getState().getAllPaneStates(), {});
  assert.deepEqual(useChatUiStore.getState().getChatSidePanelState('workspace-1', 'chat-a'), { activeTool: 'terminal' });

  // An older record's pane-owned side panel still reaches its chat first.
  storage.setItem('cairnly:renderer:chat-ui:v1', JSON.stringify({
    version: 3,
    state: {
      chatDockLayout: null,
      panes: { 'pane-legacy': { workspaceId: 'workspace-2', chatId: 'chat-c', activeTool: 'browser', browserUrl: 'http://localhost:5173' } },
      chatSidePanels: {},
      composerDrafts: {},
    },
  }));
  await useChatUiStore.persist.rehydrate();
  assert.deepEqual(useChatUiStore.getState().getAllPaneStates(), {});
  assert.deepEqual(useChatUiStore.getState().getChatSidePanelState('workspace-2', 'chat-c'), {
    activeTool: 'browser',
    browserUrl: 'http://localhost:5173',
  });
});

test('a dock\'s pane states go with the dock', () => {
  resetStore();
  const events = { add: new Set<(panel: { id: string }) => void>(), remove: new Set<(panel: { id: string }) => void>() };
  const on = (listeners: Set<(panel: { id: string }) => void>) => (listener: (panel: { id: string }) => void) => {
    listeners.add(listener);
    return { dispose: () => listeners.delete(listener) };
  };
  const dock = { onDidAddPanel: on(events.add), onDidRemovePanel: on(events.remove) };
  const emit = (listeners: Set<(panel: { id: string }) => void>, id: string) => listeners.forEach((listener) => listener({ id }));
  const store = useChatUiStore.getState();

  const release = bindPaneStatesToDock(dock as never);
  for (const paneId of ['pane-a', 'pane-b']) {
    store.setPaneState(paneId, { workspaceId: 'workspace-1', chatId: paneId });
    emit(events.add, paneId);
  }
  // A pane closed while the dock is up is the dock's own business.
  emit(events.remove, 'pane-b');
  // The new chat page's pane belongs to no chat dock.
  store.setPaneState('pane-new-chat', { workspaceId: 'workspace-1', chatId: 'draft' });

  release();
  assert.deepEqual(Object.keys(useChatUiStore.getState().getAllPaneStates()).sort(), ['pane-b', 'pane-new-chat']);
  assert.equal(events.add.size + events.remove.size, 0, 'the dock\'s events are let go');
  release();
  assert.deepEqual(Object.keys(useChatUiStore.getState().getAllPaneStates()).sort(), ['pane-b', 'pane-new-chat']);
});

// Native e2e/space-docks.test.mts exercises ChatDock registration, retention,
// account cleanup, and project removal through the per-Space root registry.
// bindPaneStatesToDock's own release contract is tested directly above.
