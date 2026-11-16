import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CHAT_TAB_COMPONENT_ID,
  PANE_CHAT_TAB_ID,
  hostedChatTabIdFor,
  isChatTabPanelId,
  paneToolIdForPanelId,
  surfaceComponentIdForPanelId,
} from '../src/renderer/src/chat-dock/tool-panels.ts';
import {
  addHostedChat,
  clearWorkbenchChatTabsForTests,
  ensureChatTabPanel,
  focusedHostedChat,
  forgetWorkspaceChatTabs,
  hostedChatsForWorkspace,
  isUnmountingChatTabs,
  isWorkbenchFullScreen,
  isWorkspaceFullScreen,
  mountChatTabs,
  mountedHostedChats,
  onWorkbenchFocusedChatChange,
  rememberPaneChatAsTab,
  removeHostedChatsWhere,
  setFocusedChatTab,
  setWorkbenchMounted,
  setWorkspaceFullScreen,
  unmountChatTabs,
  workbenchPaneChat,
} from '../src/renderer/src/chat-dock/workbench-chat-tabs.ts';

type FakePanel = { id: string; params: Record<string, unknown>; group: FakeGroup; renderer?: string; api: { setActive: () => void } };
type FakeGroup = { panels: FakePanel[] };

/** Just enough of DockviewApi for the reconciliation helpers. */
function fakeDock(initial: string[]) {
  const group: FakeGroup = { panels: [] };
  let active: FakePanel | undefined;
  const make = (id: string, params: Record<string, unknown> = {}, renderer?: string): FakePanel => {
    const panel: FakePanel = { id, params, group, renderer, api: { setActive: () => { active = panel; } } };
    return panel;
  };
  group.panels = initial.map((id) => make(id));
  active = group.panels[0];
  const api = {
    get panels() { return [...group.panels]; },
    get activeGroup() { return group; },
    get groups() { return [group]; },
    get activePanel() { return active; },
    getPanel: (id: string) => group.panels.find((panel) => panel.id === id),
    addPanel: (options: { id: string; component: string; params: Record<string, unknown>; renderer?: string; inactive?: boolean; position?: { index?: number } }) => {
      assert.equal(options.component, CHAT_TAB_COMPONENT_ID);
      const panel = make(options.id, options.params, options.renderer);
      const index = options.position?.index ?? group.panels.length;
      group.panels.splice(index, 0, panel);
      if (!options.inactive) active = panel;
      return panel;
    },
    removePanel: (panel: FakePanel) => {
      group.panels = group.panels.filter((candidate) => candidate !== panel);
      if (active === panel) active = group.panels[0];
    },
  };
  return { api, ids: () => group.panels.map((panel) => panel.id), activeId: () => active?.id };
}

const params = { paneId: 'p1', workspaceId: 'ws', chatId: 'own' };

test('chat tab ids resolve to the chat surface, never to a pane tool', () => {
  const hosted = hostedChatTabIdFor('ws 1', 'c:2');
  assert.equal(isChatTabPanelId(hosted), true);
  assert.equal(isChatTabPanelId(PANE_CHAT_TAB_ID), true);
  assert.equal(surfaceComponentIdForPanelId(hosted), CHAT_TAB_COMPONENT_ID);
  assert.equal(paneToolIdForPanelId(hosted), null);
  assert.notEqual(hostedChatTabIdFor('pane', 'x'), PANE_CHAT_TAB_ID);
});

test('full screen mounts the pane chat first, then its workspace\'s other chats, and lands on the pane chat', () => {
  clearWorkbenchChatTabsForTests();
  const dock = fakeDock(['tool-files', 'tool-terminal']);
  addHostedChat({ workspaceId: 'ws', chatId: 'b' });
  addHostedChat({ workspaceId: 'ws', chatId: 'c' });
  addHostedChat({ workspaceId: 'ws', chatId: 'b' });
  addHostedChat({ workspaceId: 'other', chatId: 'x' });
  assert.deepEqual(hostedChatsForWorkspace('ws'), ['b', 'c'], 'a chat opens as one tab');

  mountChatTabs(dock.api as never, params);
  assert.deepEqual(dock.ids(), [
    PANE_CHAT_TAB_ID,
    hostedChatTabIdFor('ws', 'b'),
    hostedChatTabIdFor('ws', 'c'),
    'tool-files',
    'tool-terminal',
  ], 'only this workspace\'s chats become tabs');
  assert.equal(dock.activeId(), PANE_CHAT_TAB_ID, 'expanding shows the chat the reader was on, not the tool tab');
  const hosted = dock.api.getPanel(hostedChatTabIdFor('ws', 'b'))!;
  assert.equal(hosted.renderer, 'always');
  assert.deepEqual(hosted.params, { ...params, hostedWorkspaceId: 'ws', hostedChatId: 'b' });

  ensureChatTabPanel(dock.api as never, params, { workspaceId: 'ws', chatId: 'c' }, { activate: true });
  assert.equal(dock.activeId(), hostedChatTabIdFor('ws', 'c'), 'reopening focuses the existing tab');
  assert.equal(dock.ids().length, 5);
});

test('returning to a full-screen workspace lands on the opened chat\'s tab', () => {
  clearWorkbenchChatTabsForTests();
  const dock = fakeDock(['tool-files']);
  addHostedChat({ workspaceId: 'ws', chatId: 'own' });
  addHostedChat({ workspaceId: 'ws', chatId: 'b' });
  mountChatTabs(dock.api as never, params);
  assert.equal(dock.activeId(), PANE_CHAT_TAB_ID);
  assert.deepEqual(dock.ids(), [PANE_CHAT_TAB_ID, hostedChatTabIdFor('ws', 'b'), 'tool-files'],
    'the pane\'s own chat is not duplicated as a hosted tab');
});

test('full screen belongs to the workspace and outlives the pane leaving it', () => {
  clearWorkbenchChatTabsForTests();
  setWorkspaceFullScreen('ws', true);
  setWorkbenchMounted('p1', { workspaceId: 'ws', chatId: 'own' });
  addHostedChat({ workspaceId: 'ws', chatId: 'b' });
  assert.equal(isWorkbenchFullScreen('p1'), true);
  assert.deepEqual(workbenchPaneChat('p1'), { workspaceId: 'ws', chatId: 'own' });
  assert.deepEqual(mountedHostedChats(), [{ workspaceId: 'ws', chatId: 'b' }]);

  // The reader opens a chat from another workspace: the pane moves there.
  rememberPaneChatAsTab('p1');
  setWorkbenchMounted('p1', null);
  assert.equal(isWorkspaceFullScreen('ws'), true, 'the workspace stays full screen');
  assert.deepEqual(hostedChatsForWorkspace('ws'), ['b', 'own'], 'the chat it showed waits as a tab');
  assert.deepEqual(mountedHostedChats(), [], 'put-away tabs are not on screen');

  setWorkspaceFullScreen('ws', false);
  assert.equal(isWorkspaceFullScreen('ws'), false);
  forgetWorkspaceChatTabs('ws');
  assert.deepEqual(hostedChatsForWorkspace('ws'), []);
});

test('leaving full screen puts chat tabs away without forgetting them', () => {
  clearWorkbenchChatTabsForTests();
  const dock = fakeDock(['tool-files']);
  addHostedChat({ workspaceId: 'ws', chatId: 'b' });
  mountChatTabs(dock.api as never, params);
  let unmountingDuringRemove = false;
  const remove = dock.api.removePanel;
  dock.api.removePanel = (panel) => {
    unmountingDuringRemove ||= isUnmountingChatTabs('p1');
    remove(panel);
  };
  unmountChatTabs('p1', dock.api as never);
  assert.deepEqual(dock.ids(), ['tool-files']);
  assert.equal(unmountingDuringRemove, true, 'removals during teardown are not user closes');
  assert.equal(isUnmountingChatTabs('p1'), false);
  assert.deepEqual(hostedChatsForWorkspace('ws'), ['b']);
});

test('the focused chat follows chat tabs only while the pane is full screen', () => {
  clearWorkbenchChatTabsForTests();
  const changes: string[] = [];
  const stop = onWorkbenchFocusedChatChange((paneId) => changes.push(paneId));
  setFocusedChatTab('p1', { workspaceId: 'ws', chatId: 'b' });
  assert.equal(focusedHostedChat('p1'), null, 'not full screen: the pane shows its own chat');

  setWorkbenchMounted('p1', { workspaceId: 'ws', chatId: 'own' });
  setFocusedChatTab('p1', { workspaceId: 'ws', chatId: 'b' });
  assert.deepEqual(focusedHostedChat('p1'), { workspaceId: 'ws', chatId: 'b' });

  setWorkbenchMounted('p1', null);
  assert.equal(focusedHostedChat('p1'), null);
  setWorkbenchMounted('p1', { workspaceId: 'ws', chatId: 'own' });
  assert.equal(focusedHostedChat('p1'), null, 'the next full screen starts on the pane chat');
  assert.ok(changes.length >= 3);
  stop();
});

test('closing a chat drops it from its workspace\'s tabs and unfocuses it', () => {
  clearWorkbenchChatTabsForTests();
  addHostedChat({ workspaceId: 'ws', chatId: 'b' });
  addHostedChat({ workspaceId: 'ws', chatId: 'c' });
  addHostedChat({ workspaceId: 'other', chatId: 'x' });
  setWorkbenchMounted('p1', { workspaceId: 'ws', chatId: 'own' });
  setFocusedChatTab('p1', { workspaceId: 'ws', chatId: 'b' });
  const removed = removeHostedChatsWhere((chat) => chat.chatId === 'b' || chat.workspaceId === 'other');
  assert.deepEqual(removed, [{ workspaceId: 'ws', chatId: 'b' }, { workspaceId: 'other', chatId: 'x' }]);
  assert.deepEqual(hostedChatsForWorkspace('ws'), ['c']);
  assert.deepEqual(hostedChatsForWorkspace('other'), []);
  assert.equal(focusedHostedChat('p1'), null);
  clearWorkbenchChatTabsForTests();
});
