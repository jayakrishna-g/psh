import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONNECTION_LOG_PANEL_COMPONENT_ID,
  FILE_PANEL_COMPONENT_ID,
  MINI_DOCK_SURFACE_COMPONENT_IDS,
  connectionLogPanelIdForHost,
  filePanelIdForPath,
  normalizeFilePanelPath,
  paneToolIdForPanelId,
  surfaceComponentIdForPanelId,
} from '../src/renderer/src/chat-dock/tool-panels';

test('file panel ids are stable across equivalent workspace-relative paths', () => {
  assert.equal(normalizeFilePanelPath('./src\\app/../app.tsx'), 'src/app.tsx');
  assert.equal(
    filePanelIdForPath('./src\\app/../app.tsx'),
    filePanelIdForPath('src/app.tsx'),
  );
});

test('dynamic file panels restore through the file surface and belong to Files', () => {
  const panelId = filePanelIdForPath('docs/hello world.md');

  assert.ok(MINI_DOCK_SURFACE_COMPONENT_IDS.includes(FILE_PANEL_COMPONENT_ID));
  assert.equal(surfaceComponentIdForPanelId(panelId), FILE_PANEL_COMPONENT_ID);
  assert.equal(paneToolIdForPanelId(panelId), 'files');
  assert.equal(paneToolIdForPanelId('tool-files'), 'files');

  const connectionLogPanelId = connectionLogPanelIdForHost('ssh-host:build');
  assert.ok(MINI_DOCK_SURFACE_COMPONENT_IDS.includes(CONNECTION_LOG_PANEL_COMPONENT_ID));
  assert.equal(surfaceComponentIdForPanelId(connectionLogPanelId), CONNECTION_LOG_PANEL_COMPONENT_ID);
  assert.equal(paneToolIdForPanelId(connectionLogPanelId), 'files');
});

test('opening files creates peer panels in the Files dock and reuses an existing path panel', async () => {
  const stored = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
  });

  const [{ openConnectionLogInFilesPane, openFileInFilesPane, setMiniDockApi }, paneState, chatUi] = await Promise.all([
    import('../src/renderer/src/chat-dock/dock-actions'),
    import('../src/renderer/src/chat-dock/conversation-pane-state-store'),
    import('../src/renderer/src/chat-dock/chat-ui-store'),
  ]);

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
    };
  };
  type FakeGroup = {
    panels: FakePanel[];
    api: { isVisible: boolean; setVisible: (visible: boolean) => void };
  };

  const panels = new Map<string, FakePanel>();
  const toolGroup: FakeGroup = {
    panels: [],
    api: {
      isVisible: true,
      setVisible(visible) { this.isVisible = visible; },
    },
  };
  const fakeApi = {
    activePanel: undefined as FakePanel | undefined,
    get panels() { return Array.from(panels.values()); },
    getPanel(id: string) { return panels.get(id); },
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
              panels: [],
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
        },
      } satisfies FakePanel;
      panels.set(options.id, panel);
      group.panels.push(panel);
      return panel;
    },
  };

  paneState.setPaneState('pane-files', { workspaceId: 'workspace-1', chatId: 'chat-1' });
  setMiniDockApi('pane-files', fakeApi as never);
  try {
    assert.equal(openFileInFilesPane('pane-files', './src/app.tsx'), true);
    assert.equal(openFileInFilesPane('pane-files', 'src/./app.tsx'), true);
    assert.equal(openFileInFilesPane('pane-files', 'src/utils.ts'), true);

    const appPanelId = 'tool-files';
    const utilsPanelId = filePanelIdForPath('src/utils.ts');
    assert.deepEqual(Array.from(panels.keys()), [appPanelId, utilsPanelId]);
    assert.equal(panels.get(appPanelId)?.title, 'app.tsx');
    assert.equal(fakeApi.activePanel?.id, utilsPanelId);
    assert.equal(panels.get(appPanelId)?.group, panels.get('tool-files')?.group);
    assert.equal(panels.get(appPanelId)?.group, panels.get(utilsPanelId)?.group);
    assert.equal(
      panels.get(utilsPanelId)?.api.getParameters<{ filePath?: string }>().filePath,
      'src/utils.ts',
    );

    assert.equal(openConnectionLogInFilesPane('pane-files', {
      hostId: 'ssh-host:build',
      path: '/tmp/first.log',
    }), true);
    assert.equal(openConnectionLogInFilesPane('pane-files', {
      hostId: 'ssh-host:build',
      path: '/tmp/latest.log',
    }), true);
    const logPanelId = connectionLogPanelIdForHost('ssh-host:build');
    const logPanel = panels.get(logPanelId);
    assert.equal(logPanel?.component, CONNECTION_LOG_PANEL_COMPONENT_ID);
    assert.equal(logPanel?.title, 'latest.log');
    assert.equal(logPanel?.group, panels.get('tool-files')?.group);
    assert.deepEqual(
      logPanel?.api.getParameters<{ connectionLogHostId?: string; connectionLogPath?: string }>(),
      {
        paneId: 'pane-files',
        workspaceId: 'workspace-1',
        chatId: 'chat-1',
        connectionLogHostId: 'ssh-host:build',
        connectionLogPath: '/tmp/latest.log',
      },
    );
  } finally {
    setMiniDockApi('pane-files', null);
    paneState.removePaneState('pane-files');
    chatUi.flushChatUiPersistence();
  }
});
