const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const persisted = new Map();
globalThis.localStorage = {
  getItem: key => persisted.get(key) ?? null,
  setItem: (key, value) => persisted.set(key, value),
  removeItem: key => persisted.delete(key),
};

let hostedChats = [];
const closedPanes = [];
const closedTabs = [];
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  // Dockview is the native boundary; exercise real renderer stores below.
  if (request === '@/chat-dock/dock-actions') return {
    closeHostedChatTabs: shouldClose => { hostedChats = hostedChats.filter(chat => !shouldClose(chat)); },
    closeChatPanel: paneId => { closedPanes.push(paneId); useChatUiStore.getState().removePaneState(paneId); },
    closeMiniDockPanel: (paneId, panelId) => closedTabs.push({ paneId, panelId }),
    forgetWorkspaceWorkbench: workspaceId => { hostedChats = hostedChats.filter(chat => chat.workspaceId !== workspaceId); },
  };
  return originalLoad.call(this, request, parent, isMain);
};
require('tsx/cjs');
const { clearArchivedChatUi, closeArchivedChatPanes, clearArchivedWorkspaceUi } = require('../src/renderer/src/features/chat/delete-chat-with-cleanup.ts');
Module._load = originalLoad;
const { useChatUiStore, flushChatUiPersistence } = require('../src/renderer/src/chat-dock/chat-ui-store.ts');
const { useRecentChatsStore } = require('../src/renderer/src/features/chat/state/recent-chats.ts');
const { rememberChatScroll, recallChatScroll } = require('../src/renderer/src/features/chat/components/chat-shell/chat-scroll-memory.ts');
const { chatStreamKey } = require('../src/renderer/src/features/chat/state/chat-stream-store.ts');
const { setWorkbenchMounted } = require('../src/renderer/src/chat-dock/workbench-chat-tabs.ts');
const { PANE_CHAT_TAB_ID } = require('../src/renderer/src/chat-dock/tool-panels.ts');

test('already-archived chat cleanup preserves unrelated drafts, history, scroll and hosted tabs', t => {
  t.after(flushChatUiPersistence);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('UI-only cleanup cannot mutate Runtime'); });
  const archived = { workspaceId: 'workspace-a', chatId: 'same-chat-id', title: 'Archived' };
  const unrelated = [
    { workspaceId: 'workspace-a', chatId: 'other-chat', title: 'Other draft' },
    { workspaceId: 'workspace-b', chatId: 'same-chat-id', title: 'Different project' },
  ];
  hostedChats = [archived, ...unrelated];
  useRecentChatsStore.setState({ chats: [archived, ...unrelated] });
  const ui = useChatUiStore.getState();
  for (const chat of [archived, ...unrelated]) {
    ui.setComposerDraft(chat.workspaceId, chat.chatId, chat.title);
    ui.patchChatSidePanelState(chat.workspaceId, chat.chatId, { activeTool: 'files' });
    rememberChatScroll(chatStreamKey(chat.workspaceId, chat.chatId), { position: { mode: 'follow' }, measurements: [] });
  }

  clearArchivedChatUi(archived.workspaceId, archived.chatId);
  clearArchivedChatUi(archived.workspaceId, archived.chatId);

  assert.deepEqual(hostedChats, unrelated);
  assert.deepEqual(useRecentChatsStore.getState().chats, unrelated);
  assert.equal(ui.getComposerDraft(archived.workspaceId, archived.chatId), '');
  assert.equal(ui.getChatSidePanelState(archived.workspaceId, archived.chatId), null);
  assert.equal(recallChatScroll(chatStreamKey(archived.workspaceId, archived.chatId)), null);
  for (const chat of unrelated) {
    assert.equal(ui.getComposerDraft(chat.workspaceId, chat.chatId), chat.title);
    assert.deepEqual(ui.getChatSidePanelState(chat.workspaceId, chat.chatId), { activeTool: 'files' });
    assert.ok(recallChatScroll(chatStreamKey(chat.workspaceId, chat.chatId)));
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test('archiving a base chat keeps a full-screen workbench and closes only its conversation tab', t => {
  closedPanes.length = 0;
  closedTabs.length = 0;
  t.after(flushChatUiPersistence);
  t.after(() => setWorkbenchMounted('full-screen', null));
  const ui = useChatUiStore.getState();
  ui.setPaneState('full-screen', { workspaceId: 'workspace-a', chatId: 'archived-chat' });
  ui.setPaneState('ordinary', { workspaceId: 'workspace-a', chatId: 'archived-chat' });
  ui.setPaneState('unrelated', { workspaceId: 'workspace-b', chatId: 'archived-chat' });
  setWorkbenchMounted('full-screen', { workspaceId: 'workspace-a', chatId: 'archived-chat' });

  assert.equal(closeArchivedChatPanes('workspace-a', 'archived-chat'), true, 'The full-screen workbench remains mounted');

  assert.deepEqual(closedPanes, ['ordinary']);
  assert.deepEqual(closedTabs, [{ paneId: 'full-screen', panelId: PANE_CHAT_TAB_ID }]);
  assert.ok(ui.getPaneState('unrelated'));
  assert.ok(ui.getPaneState('full-screen'));
});

test('project archival clears only its panes, hosted tabs, drafts and recent history without a Runtime mutation', t => {
  t.after(flushChatUiPersistence);
  closedPanes.length = 0;
  useChatUiStore.setState({ panes: {}, composerDrafts: {}, chatSidePanels: {} });
  const archived = { workspaceId: 'archived-project', chatId: 'worker', title: 'Archived worker' };
  const unrelated = { workspaceId: 'unrelated-project', chatId: 'worker', title: 'Unrelated worker' };
  hostedChats = [archived, unrelated];
  useRecentChatsStore.setState({ chats: [archived, unrelated] });
  const ui = useChatUiStore.getState();
  for (const chat of [archived, unrelated]) {
    ui.setPaneState(chat.workspaceId, { workspaceId: chat.workspaceId, chatId: chat.chatId });
    ui.setComposerDraft(chat.workspaceId, chat.chatId, chat.title);
    ui.patchChatSidePanelState(chat.workspaceId, chat.chatId, { activeTool: 'files' });
  }
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Cleanup cannot archive again'); });

  clearArchivedWorkspaceUi(archived.workspaceId);
  clearArchivedWorkspaceUi(archived.workspaceId);

  assert.deepEqual(closedPanes, [archived.workspaceId]);
  assert.deepEqual(hostedChats, [unrelated]);
  assert.deepEqual(useRecentChatsStore.getState().chats, [unrelated]);
  assert.equal(ui.getComposerDraft(archived.workspaceId, archived.chatId), '');
  assert.equal(ui.getPaneState(archived.workspaceId), null);
  assert.equal(ui.getComposerDraft(unrelated.workspaceId, unrelated.chatId), unrelated.title);
  assert.ok(ui.getPaneState(unrelated.workspaceId));
  assert.deepEqual(ui.getChatSidePanelState(unrelated.workspaceId, unrelated.chatId), { activeTool: 'files' });
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});
