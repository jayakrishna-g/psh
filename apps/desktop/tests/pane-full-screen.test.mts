import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const stored = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  },
});

const React = await import('react');
const { renderToStaticMarkup } = await import('react-dom/server');
const {
  MINI_DOCK_ADD_PANEL_COMPONENT,
  openNewChatTab,
  setMiniDockApi,
  setMiniDockHost,
  splitWorkbenchGroup,
  syncOpenedChats,
} = await import('../src/renderer/src/chat-dock/dock-actions.ts');
const { registerRootDock, updateRootDock } = await import('../src/renderer/src/chat-dock/root-dock-registry.ts');
const { NEW_CHAT_TAB_ID, PANE_CHAT_TAB_ID } = await import('../src/renderer/src/chat-dock/tool-panels.ts');
const { addHostedChat, clearWorkbenchChatTabsForTests, setFocusedChatTab, setWorkbenchMounted } = await import(
  '../src/renderer/src/chat-dock/workbench-chat-tabs.ts'
);
const { removePaneState, setPaneState } = await import('../src/renderer/src/chat-dock/conversation-pane-state-store.ts');
const { flushChatUiPersistence } = await import('../src/renderer/src/chat-dock/chat-ui-store.ts');
const { useActiveChatStore } = await import('../src/renderer/src/state/active-chat-store.ts');
const { chatStreamKey } = await import('../src/renderer/src/features/chat/state/chat-stream-store.ts');
const { subscribePaneFullScreen, togglePaneFullScreen, usePaneFullScreen } = await import(
  '../src/renderer/src/chat-dock/pane-full-screen.ts'
);
const { offerTitleBarSlot, registerTopBar, useTopBarPlacement } = await import(
  '../src/renderer/src/chat-dock/workbench-title-bar.tsx'
);
const { newChatComposerPreferences } = await import('../src/renderer/src/features/settings/lib/defaults-store.ts');

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

function fakeHost({ visible }: { visible: boolean }) {
  const calls: string[] = [];
  const state = { visible, maximized: false };
  const host = {
    isVisible: () => state.visible,
    setVisible: (next: boolean) => {
      calls.push(`visible:${next}`);
      state.visible = next;
    },
    isMaximized: () => state.maximized,
    toggleMaximized: () => {
      state.maximized = !state.maximized;
      calls.push(state.maximized ? 'maximize' : 'restore');
    },
  };
  return { host, state, calls };
}

test('the top bar toggle opens a collapsed side panel straight into full screen', () => {
  const { host, state, calls } = fakeHost({ visible: false });
  setMiniDockHost('pane-collapsed', host);
  try {
    togglePaneFullScreen('pane-collapsed');
    assert.deepEqual(calls, ['visible:true', 'maximize']);
    // Leaving full screen keeps the side panel open.
    togglePaneFullScreen('pane-collapsed');
    assert.deepEqual(calls, ['visible:true', 'maximize', 'restore']);
    assert.equal(state.visible, true);
    // An open panel only expands.
    calls.length = 0;
    togglePaneFullScreen('pane-collapsed');
    assert.deepEqual(calls, ['maximize']);
    // A pane without a side panel shell ignores it.
    togglePaneFullScreen('pane-missing');
  } finally {
    setMiniDockHost('pane-collapsed', null);
  }
});

test('the full-screen state follows its own pane only', () => {
  const Probe = ({ paneId }: { paneId?: string }) =>
    React.createElement('span', null, String(usePaneFullScreen(paneId)));
  const render = (paneId?: string) => renderToStaticMarkup(React.createElement(Probe, { paneId }));
  const changes: string[] = [];
  const unsubscribe = subscribePaneFullScreen('p1', () => changes.push('p1'));
  try {
    assert.equal(render('p1'), '<span>false</span>');
    setWorkbenchMounted('p2', { workspaceId: 'ws', chatId: 'other' });
    assert.deepEqual(changes, [], 'another pane going full screen is not this one');
    setWorkbenchMounted('p1', { workspaceId: 'ws', chatId: 'chat' });
    assert.deepEqual(changes, ['p1']);
    assert.equal(render('p1'), '<span>true</span>');
    assert.equal(render(undefined), '<span>false</span>', 'no pane, no full screen');
    setWorkbenchMounted('p1', null);
    assert.deepEqual(changes, ['p1', 'p1']);
    assert.equal(render('p1'), '<span>false</span>');
    unsubscribe();
    setWorkbenchMounted('p1', { workspaceId: 'ws', chatId: 'chat' });
    assert.deepEqual(changes, ['p1', 'p1']);
  } finally {
    unsubscribe();
    clearWorkbenchChatTabsForTests();
  }
});

test('a full-screen workspace lights only the chat tab the reader is on', () => {
  const keys = (...chats: Array<[string, string]>) => chats.map(([ws, chat]) => chatStreamKey(ws, chat)).sort();
  const sorted = (set: ReadonlySet<string>) => [...set].sort();
  setPaneState('pane-fs', { workspaceId: 'ws', chatId: 'own' });
  setPaneState('pane-split', { workspaceId: 'ws-2', chatId: 'split' });
  // Both panes are the chat dock's, side by side.
  const dockPanes = new Set(['pane-fs', 'pane-split']);
  const dock = { getPanel: (id: string) => (dockPanes.has(id) ? {} : undefined) } as never;
  const releaseDock = registerRootDock(dock);
  updateRootDock(dock, ['ws', 'ws-2'], true);
  setWorkbenchMounted('pane-fs', { workspaceId: 'ws', chatId: 'own' });
  addHostedChat({ workspaceId: 'ws', chatId: 'tab' });
  try {
    syncOpenedChats();
    let state = useActiveChatStore.getState();
    assert.deepEqual(sorted(state.openedChatKeys), keys(['ws', 'own'], ['ws', 'tab'], ['ws-2', 'split']),
      'every mounted chat still streams in the foreground');
    assert.deepEqual(sorted(state.shownChatKeys), keys(['ws', 'own'], ['ws-2', 'split']),
      'full screen starts on the pane chat; a split pane keeps its own row');

    setFocusedChatTab('pane-fs', { workspaceId: 'ws', chatId: 'tab' });
    syncOpenedChats();
    state = useActiveChatStore.getState();
    assert.deepEqual(sorted(state.shownChatKeys), keys(['ws', 'tab'], ['ws-2', 'split']),
      'moving to another chat tab moves the highlight with it');
  } finally {
    releaseDock();
    removePaneState('pane-fs');
    removePaneState('pane-split');
    clearWorkbenchChatTabsForTests();
    useActiveChatStore.getState().clear();
    flushChatUiPersistence();
  }
});

test('full screen sits in the top bar beside the side bar toggle, not the side panel rail', () => {
  const en = JSON.parse(source('../../../packages/localization/renderer/en/chat.json'));
  const zh = JSON.parse(source('../../../packages/localization/renderer/zh-CN/chat.json'));

  assert.equal(en.full_screen, 'Full screen');
  assert.equal(en.exit_full_screen, 'Exit full screen');
  assert.ok(zh.full_screen && zh.exit_full_screen);
  assert.equal(en.expand_panel, undefined);
});

test('full screen without the custom title bar, the tab strip carries the top bar of the chat tab in view', () => {
  const Probe = ({ paneId, chatId }: { paneId?: string; chatId: string }) =>
    React.createElement('span', null, useTopBarPlacement(paneId, { workspaceId: 'ws', chatId }).kind);
  const where = (chatId: string, paneId: string | undefined = 'pane-bar') =>
    renderToStaticMarkup(React.createElement(Probe, { paneId, chatId })).replace(/<\/?span>/g, '');
  const own = { workspaceId: 'ws', chatId: 'own' };
  const tab = { workspaceId: 'ws', chatId: 'tab' };
  const start = {} as HTMLElement;
  const end = {} as HTMLElement;
  const undo: Array<() => void> = [];
  try {
    assert.equal(where('own'), 'row', 'out of full screen, a bar keeps its own row');
    assert.equal(where('own', undefined), 'row', 'and so does a chat shown in no pane');

    setWorkbenchMounted('pane-bar', own);
    const ownBar = registerTopBar('pane-bar', own);
    assert.equal(where('own'), 'hidden', 'the pane chat waits for the strip to offer its slots');
    undo.push(offerTitleBarSlot('pane-bar', 'start', start), offerTitleBarSlot('pane-bar', 'end', end));
    assert.equal(where('own'), 'strip');
    assert.equal(where('tab'), 'hidden', 'another chat tab stays out of the strip');

    // The reader moves to a chat tab still loading: the pane's bar stands in
    // until that chat's bar mounts, then gives the strip up to it.
    setFocusedChatTab('pane-bar', tab);
    assert.equal(where('own'), 'strip');
    const tabBar = registerTopBar('pane-bar', tab);
    assert.equal(where('tab'), 'strip', 'the strip follows the chat tab the reader is on');
    assert.equal(where('own'), 'hidden');
    tabBar();
    assert.equal(where('own'), 'strip', 'and falls back when that bar goes away');

    // A slot offered again (the conversation's tab moved group) outlives the
    // withdrawal of the one it replaced.
    undo.push(offerTitleBarSlot('pane-bar', 'end', {} as HTMLElement));
    undo[1]();
    assert.equal(where('own'), 'strip');
    undo[2]();
    assert.equal(where('own'), 'hidden');

    ownBar();
    setWorkbenchMounted('pane-bar', null);
    assert.equal(where('own'), 'row', 'leaving full screen hands the bar back to its row');

    // The custom title bar carries the bar in full screen: nothing moves.
    setWorkbenchMounted('pane-bar', own);
    undo.push(registerTopBar('pane-bar', own), offerTitleBarSlot('pane-bar', 'end', end));
    Object.assign(globalThis, { window: { electronAPI: { customTitleBar: true } } });
    assert.equal(where('own'), 'row');
  } finally {
    delete (globalThis as { window?: unknown }).window;
    undo.forEach((step) => step());
    clearWorkbenchChatTabsForTests();
  }
});

test('without the chat dock, only a mounted workbench\'s chats light in the sidebar', () => {
  // The new chat page: its workbench is mounted, while panes of an earlier
  // chat dock left their states behind.
  const key = (chatId: string) => chatStreamKey('ws', chatId);
  setPaneState('pane-gone', { workspaceId: 'ws', chatId: 'stale' });
  setPaneState('pane-new', { workspaceId: 'ws', chatId: 'draft' });
  setMiniDockApi('pane-new', {} as never);
  setWorkbenchMounted('pane-new', { workspaceId: 'ws', chatId: 'draft' });
  addHostedChat({ workspaceId: 'ws', chatId: 'tab' });
  try {
    syncOpenedChats();
    let state = useActiveChatStore.getState();
    assert.deepEqual([...state.shownChatKeys], [key('draft')], 'a pane gone with its dock lights nothing');
    assert.deepEqual([...state.openedChatKeys].sort(), [key('draft'), key('tab')].sort());
    assert.deepEqual([...state.fullScreenWorkspaceIds], ['ws']);

    setFocusedChatTab('pane-new', { workspaceId: 'ws', chatId: 'tab' });
    syncOpenedChats();
    state = useActiveChatStore.getState();
    assert.deepEqual([...state.shownChatKeys], [key('tab')], 'the chat tab in view lights');
  } finally {
    setMiniDockApi('pane-new', null);
    removePaneState('pane-gone');
    removePaneState('pane-new');
    clearWorkbenchChatTabsForTests();
    useActiveChatStore.getState().clear();
    flushChatUiPersistence();
  }
});

test('full screen, a new tab can be a new chat, and chats close from their tabs, not the bar', () => {
  const en = JSON.parse(source('../../../packages/localization/renderer/en/chat.json'));
  const zh = JSON.parse(source('../../../packages/localization/renderer/zh-CN/chat.json'));
  assert.equal(en.picker_hint_chat, 'Start a conversation in this workspace.');
  assert.ok(zh.picker_hint_chat);
  assert.deepEqual(
    newChatComposerPreferences({ mode: 'plan', llmId: 'model-a' } as never),
    { mode: 'plan', auto_mode: false, llm_id: 'model-a', incognito: false, extra_tool_server_ids: [], disabled_mcp_server_ids: [] },
  );
});

test('a new chat tab is the new chat page, one per workbench, and only in full screen', () => {
  const added: Array<{ id: string; component: string; params: unknown }> = [];
  const activated: string[] = [];
  const panels = new Map<string, { api: { setActive: () => void } }>();
  const panel = (id: string) => ({ api: { setActive: () => activated.push(id) } });
  setMiniDockApi('pane-draft', {
    getPanel: (id: string) => panels.get(id),
    addPanel: (options: { id: string; component: string; params: unknown }) => {
      added.push(options);
      panels.set(options.id, panel(options.id));
    },
  } as never);
  try {
    assert.equal(openNewChatTab('pane-draft'), false, 'outside full screen there are no chat tabs');
    setWorkbenchMounted('pane-draft', { workspaceId: 'ws', chatId: 'own' });
    assert.equal(openNewChatTab('pane-draft'), true);
    assert.deepEqual(
      added.map(({ id, component, params }) => [id, component, params]),
      [[NEW_CHAT_TAB_ID, 'tool-chat', { paneId: 'pane-draft', workspaceId: 'ws', chatId: 'own', newChatDraft: true }]],
    );
    assert.equal(openNewChatTab('pane-draft'), true);
    assert.equal(added.length, 1, 'asking again shows the draft there is');
    assert.deepEqual(activated, [NEW_CHAT_TAB_ID]);

    // A new chat page's workbench is a draft already: it shows its own.
    setWorkbenchMounted('pane-draft', { workspaceId: 'ws', chatId: '__new__' });
    panels.set(PANE_CHAT_TAB_ID, panel(PANE_CHAT_TAB_ID));
    assert.equal(openNewChatTab('pane-draft'), true);
    assert.deepEqual(activated, [NEW_CHAT_TAB_ID, PANE_CHAT_TAB_ID]);
    assert.equal(added.length, 1);
  } finally {
    setMiniDockApi('pane-draft', null);
    clearWorkbenchChatTabsForTests();
  }
});

test('full screen, each workbench group splits in half from the end of its tab strip', () => {
  const added: Array<Record<string, unknown>> = [];
  const activated: string[] = [];
  setPaneState('pane-split', { workspaceId: 'ws', chatId: 'own' });
  setMiniDockApi('pane-split', {
    addPanel: (options: Record<string, unknown>) => added.push(options),
    getPanel: (id: string) => ({ api: { setActive: () => activated.push(id) } }),
  } as never);
  const group = { api: { width: 993 } };
  try {
    assert.equal(splitWorkbenchGroup('pane-split', group as never), true);
    assert.equal(added.length, 1);
    const [split] = added as Array<{ id: string; component: string; position: unknown; initialWidth: number }>;
    assert.equal(split.component, MINI_DOCK_ADD_PANEL_COMPONENT, 'the new half opens onto the New tab chooser');
    assert.deepEqual(split.position, { referenceGroup: group, direction: 'right' });
    assert.equal(split.initialWidth, 497, 'it takes half of the group it splits, not an even share of the row');
    assert.deepEqual(activated, [split.id]);
  } finally {
    setMiniDockApi('pane-split', null);
    removePaneState('pane-split');
    flushChatUiPersistence();
  }
  const en = JSON.parse(source('../../../packages/localization/renderer/en/chat.json'));
  const zh = JSON.parse(source('../../../packages/localization/renderer/zh-CN/chat.json'));
  assert.equal(en.split_right, 'Split right');
  assert.ok(zh.split_right);
});
