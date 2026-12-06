import assert from 'node:assert/strict';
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

const { alwaysStartsCollapsed, sidePanelForNewChat, sidePanelStartsOpen } = await import(
  '../src/renderer/src/chat-dock/side-panel-start.ts'
);
const { flushChatUiPersistence, useChatUiStore } = await import('../src/renderer/src/chat-dock/chat-ui-store.ts');
const { NEW_CHAT_DRAFT_CHAT_ID } = await import('../src/renderer/src/features/chat/lib/new-chat-draft.ts');


test('the New Chat page starts collapsed every time; a chat comes back as its reader left it', () => {
  assert.equal(alwaysStartsCollapsed(NEW_CHAT_DRAFT_CHAT_ID), true);
  assert.equal(alwaysStartsCollapsed('chat_abc'), false);
  const left = { toolsCollapsed: false, activeTool: 'git' as const, miniDockState: { panels: {} } };
  assert.equal(sidePanelStartsOpen(NEW_CHAT_DRAFT_CHAT_ID, left), false, 'left open there, collapsed all the same');
  assert.equal(sidePanelStartsOpen(NEW_CHAT_DRAFT_CHAT_ID, null), false);
  assert.equal(sidePanelStartsOpen('chat_abc', left), true, 'a chat the reader opened it in comes back open');
  assert.equal(sidePanelStartsOpen('chat_abc', { ...left, toolsCollapsed: true }), false, 'and one they closed it in comes back closed');
  // A record from before the choice was kept: open only when it has tools to show.
  assert.equal(sidePanelStartsOpen('chat_abc', { activeTool: 'tasks' }), true);
  assert.equal(sidePanelStartsOpen('chat_abc', { miniDockState: { panels: {} } }), true);
  assert.equal(sidePanelStartsOpen('chat_abc', {}), false);
  assert.equal(sidePanelStartsOpen('chat_abc', null), false, 'a chat nobody opened it in starts collapsed');
});

test('a chat created from the New Chat page starts collapsed, with the tools set up there kept', () => {
  assert.equal(sidePanelForNewChat(null), null, 'nothing set up, nothing to carry');
  const draft = { toolsCollapsed: false, activeTool: 'git' as const, sidePanelWidth: 0.34 };
  const created = sidePanelForNewChat(draft);
  assert.deepEqual(created, { toolsCollapsed: true, activeTool: 'git', sidePanelWidth: 0.34 });
  assert.equal(sidePanelStartsOpen('chat_new', created), false, 'opened on the page, put away in the chat');
  const live = { panels: { 'tool-git': {} } };
  assert.deepEqual(sidePanelForNewChat(null, live), { miniDockState: live, toolsCollapsed: true }, 'the live workbench is kept too');
  assert.equal(draft.toolsCollapsed, false, 'the page\'s own record is not rewritten');
});

test('opening the panel in a chat is kept for that chat across a restart, and never on the New Chat page', () => {
  const ws = 'ws_1';
  const store = useChatUiStore;
  store.setState({ chatSidePanels: {} });
  // As the dock records them: the reader opens the panel in one chat and on the
  // New Chat page, and closes it in another chat.
  store.getState().patchChatSidePanelState(ws, 'chat_open', { toolsCollapsed: false, activeTool: 'files' });
  store.getState().patchChatSidePanelState(ws, 'chat_closed', { toolsCollapsed: true, activeTool: 'files' });
  store.getState().patchChatSidePanelState(ws, NEW_CHAT_DRAFT_CHAT_ID, { toolsCollapsed: false, activeTool: 'git' });
  flushChatUiPersistence();
  // A restart reads back exactly what was written to storage.
  const record = JSON.parse(stored.get('cairnly:renderer:chat-ui:v1') ?? '{}').state?.chatSidePanels ?? {};
  const restored = (chatId: string) => sidePanelStartsOpen(chatId, record[JSON.stringify([ws, chatId])]);
  assert.equal(restored('chat_open'), true);
  assert.equal(restored('chat_closed'), false);
  assert.equal(restored('chat_never_touched'), false);
  assert.equal(restored(NEW_CHAT_DRAFT_CHAT_ID), false, 'what was left open on the New Chat page is not brought back');
  store.setState({ chatSidePanels: {} });
  flushChatUiPersistence();
});
