import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * Behaviour of the side-panel shell when the workbench runs out of tabs:
 *   - closing the last tab collapses the side panel, and
 *   - reopening an empty workbench opens a "New tab" chooser rather than the
 *     bare Home watermark (no tab strip, no way forward).
 *
 * Uses the same fake-dock pattern as file-panel-routing.test.mts. The
 * remove-handler registered here mirrors the wiring ConversationMiniDock
 * performs on the real dockview api.
 */

const stored = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  },
});

type FakePanel = {
  id: string;
  title?: string;
  component?: string;
  params: Record<string, unknown>;
  group: FakeGroup;
  api: {
    id: string;
    component?: string;
    setTitle: (title: string) => void;
    setActive: () => void;
    getParameters: <T>() => T;
    updateParameters: (params: Record<string, unknown>) => void;
    close: () => void;
  };
};
type FakeGroup = {
  panels: FakePanel[];
  api: { isVisible: boolean; setVisible: (visible: boolean) => void };
};

type RemoveListener = (panel: FakePanel) => void;

function makeFakeDock() {
  const panels = new Map<string, FakePanel>();
  const removeListeners: RemoveListener[] = [];
  const toolGroup: FakeGroup = {
    panels: [],
    api: {
      isVisible: true,
      setVisible(visible: boolean) { this.isVisible = visible; },
    },
  };

  const fakeApi = {
    activePanel: undefined as FakePanel | undefined,
    get panels() { return Array.from(panels.values()); },
    getPanel: (id: string) => panels.get(id),
    addPanel(options: {
      id: string;
      component?: string;
      title?: string;
      params?: Record<string, unknown>;
      position?: {
        referenceGroup?: FakeGroup;
        referencePanel?: FakePanel;
        direction?: 'within' | 'left' | 'right';
      };
    }) {
      let params = options.params ?? {};
      const group = options.position?.referenceGroup
        ?? (options.position?.referencePanel && options.position.direction !== 'within'
          ? {
              panels: [] as FakePanel[],
              api: {
                isVisible: true,
                setVisible(visible: boolean) { this.isVisible = visible; },
              },
            }
          : toolGroup);
      const panel = {
        id: options.id,
        title: options.title,
        component: options.component,
        get params() { return params; },
        group,
        api: {
          id: options.id,
          component: options.component,
          setTitle: (title: string) => { panel.title = title; },
          setActive: () => { fakeApi.activePanel = panel; },
          getParameters: <T,>() => params as T,
          updateParameters: (next: Record<string, unknown>) => { params = next; },
          close: () => {
            panels.delete(options.id);
            const at = group.panels.indexOf(panel);
            if (at >= 0) group.panels.splice(at, 1);
            fakeApi.activePanel = group.panels[group.panels.length - 1];
            for (const listener of removeListeners) listener(panel);
          },
        },
      } satisfies FakePanel;
      panels.set(options.id, panel);
      group.panels.push(panel);
      return panel;
    },
    removePanel: (panel: FakePanel) => panel.api.close(),
    onDidRemovePanel: (listener: RemoveListener) => {
      removeListeners.push(listener);
      return {
        dispose: () => {
          const at = removeListeners.indexOf(listener);
          if (at >= 0) removeListeners.splice(at, 1);
        },
      };
    },
  };
  return { fakeApi, panels, toolGroup };
}

test('closing the last workbench tab collapses the side panel, and reopening opens a New tab chooser', async () => {
  const [
    {
      collapseMiniDockIfEmpty,
      openNewMiniDockPanel,
      setMiniDockApi,
      setMiniDockHost,
      toggleToolsPanel,
    },
    paneState,
    chatUi,
  ] = await Promise.all([
    import('../src/renderer/src/chat-dock/dock-actions'),
    import('../src/renderer/src/chat-dock/conversation-pane-state-store'),
    import('../src/renderer/src/chat-dock/chat-ui-store'),
  ]);

  const { fakeApi, panels } = makeFakeDock();
  let hostVisible = true;
  const host = {
    isVisible: () => hostVisible,
    setVisible(next: boolean) { hostVisible = next; },
  };

  paneState.setPaneState('pane-empty', { workspaceId: 'workspace-1', chatId: 'chat-1' });
  setMiniDockApi('pane-empty', fakeApi as never);
  setMiniDockHost('pane-empty', host as never);
  // Same handler ConversationMiniDock registers on the dockview api.
  fakeApi.onDidRemovePanel(() => collapseMiniDockIfEmpty('pane-empty', fakeApi as never));
  try {
    // Open a New tab chooser, then close it: the panel must collapse.
    assert.equal(openNewMiniDockPanel('pane-empty'), true);
    const chooser = fakeApi.activePanel;
    assert.ok(chooser);
    chooser.api.close();
    assert.equal(hostVisible, false, 'closing the last tab should collapse the side panel');

    // The toggle button on a collapsed, empty workbench opens a New tab chooser.
    toggleToolsPanel('pane-empty');
    assert.equal(hostVisible, true, 'toggle should reopen the side panel');
    const opened = [...panels.values()].filter((panel) => panel.api.component === 'tool-add');
    assert.equal(opened.length, 1, 'reopen should create exactly one chooser tab');
    assert.equal(fakeApi.activePanel?.api.component, 'tool-add');
    assert.equal(fakeApi.activePanel?.title, 'New tab');
  } finally {
    setMiniDockApi('pane-empty', null);
    setMiniDockHost('pane-empty', null);
    paneState.removePaneState('pane-empty');
    chatUi.flushChatUiPersistence();
  }
});

test('closing a tab while others remain open keeps the side panel expanded', async () => {
  const [
    { collapseMiniDockIfEmpty, openNewMiniDockPanel, setMiniDockApi, setMiniDockHost, togglePaneTool },
    paneState,
    chatUi,
  ] = await Promise.all([
    import('../src/renderer/src/chat-dock/dock-actions'),
    import('../src/renderer/src/chat-dock/conversation-pane-state-store'),
    import('../src/renderer/src/chat-dock/chat-ui-store'),
  ]);

  const { fakeApi, panels } = makeFakeDock();
  let hostVisible = true;
  const host = {
    isVisible: () => hostVisible,
    setVisible(next: boolean) { hostVisible = next; },
  };

  paneState.setPaneState('pane-two', { workspaceId: 'workspace-1', chatId: 'chat-1' });
  setMiniDockApi('pane-two', fakeApi as never);
  setMiniDockHost('pane-two', host as never);
  fakeApi.onDidRemovePanel(() => collapseMiniDockIfEmpty('pane-two', fakeApi as never));
  try {
    assert.equal(togglePaneTool('pane-two', 'files'), true);
    assert.equal(openNewMiniDockPanel('pane-two'), true);
    const chooser = fakeApi.activePanel;
    assert.ok(chooser);
    chooser.api.close();
    assert.equal(hostVisible, true, 'panel stays open while the Files tab remains');
    assert.equal(panels.size, 1, 'only the Files tab remains');
  } finally {
    setMiniDockApi('pane-two', null);
    setMiniDockHost('pane-two', null);
    paneState.removePaneState('pane-two');
    chatUi.flushChatUiPersistence();
  }
});

test('Git follows the Explorer flow: the chooser stays until a diff replaces it', async () => {
  const [
    {
      collapseMiniDockIfEmpty,
      openGitCommitInPane,
      openGitDiffInPane,
      openNewMiniDockPanel,
      replaceMiniDockAddPanel,
      setMiniDockApi,
      setMiniDockHost,
      setSecondarySidebar,
      togglePaneTool,
    },
    paneState,
    chatUi,
  ] = await Promise.all([
    import('../src/renderer/src/chat-dock/dock-actions'),
    import('../src/renderer/src/chat-dock/conversation-pane-state-store'),
    import('../src/renderer/src/chat-dock/chat-ui-store'),
  ]);

  const { fakeApi, toolGroup } = makeFakeDock();
  let hostVisible = true;
  const host = {
    isVisible: () => hostVisible,
    setVisible(next: boolean) { hostVisible = next; },
  };
  const shown: string[] = [];
  const sidebar = {
    show: (view: string) => { shown.push(view); hostVisible = true; },
    select: () => {},
    isActive: () => false,
  };

  paneState.setPaneState('pane-git', { workspaceId: 'workspace-1', chatId: 'chat-git' });
  setMiniDockApi('pane-git', fakeApi as never);
  setMiniDockHost('pane-git', host as never);
  setSecondarySidebar('pane-git', sidebar as never);
  fakeApi.onDidRemovePanel(() => collapseMiniDockIfEmpty('pane-git', fakeApi as never));
  try {
    // Picking Git diffs keeps the chooser tab (the panel never empties) and
    // opens Git in the secondary sidebar — exactly what Files does.
    assert.equal(openNewMiniDockPanel('pane-git'), true);
    const chooser = fakeApi.activePanel;
    assert.ok(chooser);
    assert.equal(replaceMiniDockAddPanel('pane-git', chooser.id, { type: 'tool', tool: 'git' }), true);
    assert.deepEqual(shown, ['git']);
    assert.equal(hostVisible, true);
    assert.deepEqual(fakeApi.panels.map((panel) => panel.id), [chooser.id]);

    // Showing Git opens no diff by itself; a file the reader picks replaces
    // the chooser rather than adding a tab beside it.
    assert.equal(openGitDiffInPane('pane-git', { path: 'src/app.ts' } as never), true);
    assert.deepEqual(fakeApi.panels.map((panel) => panel.id), ['tool-git:.:all:src%2Fapp.ts']);
    assert.equal(fakeApi.panels[0].group, toolGroup);
    assert.equal(hostVisible, true);

    // A commit diff picked from Source Control history does the same.
    assert.equal(openNewMiniDockPanel('pane-git'), true);
    const commitChooser = fakeApi.activePanel;
    assert.ok(commitChooser);
    assert.equal(openGitCommitInPane('pane-git', { hash: 'abcdef1234567890', message: 'Fix' } as never, '.'), true);
    assert.deepEqual(
      fakeApi.panels.map((panel) => panel.id),
      ['tool-git:.:all:src%2Fapp.ts', 'tool-git-commit:.:abcdef1234567890:all'],
    );
    fakeApi.panels[1].api.close();

    // Closing the last diff collapses the panel, like closing the last file.
    fakeApi.panels[0].api.close();
    assert.equal(hostVisible, false);

    // The Git header button on an empty workbench lands on a chooser tab,
    // never on a blank workbench area.
    togglePaneTool('pane-git', 'git');
    assert.equal(hostVisible, true);
    assert.deepEqual(fakeApi.panels.map((panel) => panel.api.component), ['tool-add']);
  } finally {
    setSecondarySidebar('pane-git', null);
    setMiniDockApi('pane-git', null);
    setMiniDockHost('pane-git', null);
    paneState.removePaneState('pane-git');
    chatUi.flushChatUiPersistence();
  }
});
