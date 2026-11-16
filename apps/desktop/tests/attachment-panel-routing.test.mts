import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ATTACHMENT_PANEL_COMPONENT_ID,
  attachmentPanelIdForRef,
  draftAttachmentPanelIdForRef,
  paneToolIdForPanelId,
  surfaceComponentIdForPanelId,
} from '../src/renderer/src/chat-dock/tool-panels';

test('attachment panels have stable scope-specific ids and belong to the Files side panel', () => {
  const panelId = attachmentPanelIdForRef('chat_12345678', 'ref_abcdefgh');

  assert.equal(
    panelId,
    attachmentPanelIdForRef('chat_12345678', 'ref_abcdefgh'),
  );
  assert.equal(surfaceComponentIdForPanelId(panelId), ATTACHMENT_PANEL_COMPONENT_ID);
  assert.equal(paneToolIdForPanelId(panelId), 'files');

  const draftPanelId = draftAttachmentPanelIdForRef('draft_12345678', 'ref_abcdefgh');
  assert.equal(
    draftPanelId,
    draftAttachmentPanelIdForRef('draft_12345678', 'ref_abcdefgh'),
  );
  assert.notEqual(draftPanelId, panelId);
  assert.equal(surfaceComponentIdForPanelId(draftPanelId), ATTACHMENT_PANEL_COMPONENT_ID);
  assert.equal(paneToolIdForPanelId(draftPanelId), 'files');
});

test('opening a Chat attachment creates and reuses an active side-panel tab', async () => {
  const stored = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
  });
  const [{
    openChatAttachmentInPane,
    openDraftAttachmentInPane,
    promoteDraftAttachmentPanelsInPane,
    setMiniDockApi,
  }, paneState, chatUi] = await Promise.all([
    import('../src/renderer/src/chat-dock/dock-actions'),
    import('../src/renderer/src/chat-dock/conversation-pane-state-store'),
    import('../src/renderer/src/chat-dock/chat-ui-store'),
  ]);

  type FakeGroup = {
    panels: FakePanel[];
    api: { isVisible: boolean; setVisible: (visible: boolean) => void };
  };
  type FakePanel = {
    id: string;
    group: FakeGroup;
    api: {
      id: string;
      setActive: () => void;
      getParameters: <T>() => T;
      updateParameters: (params: Record<string, unknown>) => void;
      close: () => void;
    };
  };
  const panels = new Map<string, FakePanel>();
  const group: FakeGroup = {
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
    addPanel(options: { id: string; params?: Record<string, unknown>; position?: { referenceGroup?: FakeGroup } }) {
      let params = options.params ?? {};
      const panel = {
        id: options.id,
        group: options.position?.referenceGroup ?? group,
        api: {
          id: options.id,
          setActive: () => { fakeApi.activePanel = panel; },
          getParameters: <T,>() => params as T,
          updateParameters: (next: Record<string, unknown>) => { params = next; },
          close: () => {
            panels.delete(options.id);
            panel.group.panels = panel.group.panels.filter((candidate) => candidate !== panel);
            if (fakeApi.activePanel === panel) fakeApi.activePanel = undefined;
          },
        },
      } satisfies FakePanel;
      panels.set(options.id, panel);
      panel.group.panels.push(panel);
    },
  };

  paneState.setPaneState('pane-attachment', {
    workspaceId: 'workspace-1',
    chatId: 'chat_12345678',
  });
  setMiniDockApi('pane-attachment', fakeApi as never);
  try {
    const input = {
      refId: 'ref_abcdefgh',
      displayName: 'report.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 42,
    };
    assert.equal(openChatAttachmentInPane('pane-attachment', input), true);
    assert.equal(openChatAttachmentInPane('pane-attachment', input), true);

    const panelId = attachmentPanelIdForRef('chat_12345678', input.refId);
    assert.deepEqual(Array.from(panels.keys()), ['tool-files', panelId]);
    assert.equal(fakeApi.activePanel?.id, panelId);
    assert.deepEqual(
      panels.get(panelId)?.api.getParameters<Record<string, unknown>>(),
      {
        paneId: 'pane-attachment',
        workspaceId: 'workspace-1',
        chatId: 'chat_12345678',
        attachmentRefId: input.refId,
        attachmentName: input.displayName,
        attachmentMediaType: input.mediaType,
        attachmentSizeBytes: input.sizeBytes,
      },
    );

    const draftInput = {
      ...input,
      draftId: 'draft_12345678',
    };
    assert.equal(openDraftAttachmentInPane('pane-attachment', draftInput), true);
    assert.equal(openDraftAttachmentInPane('pane-attachment', draftInput), true);

    const draftPanelId = draftAttachmentPanelIdForRef(draftInput.draftId, input.refId);
    assert.equal(fakeApi.activePanel?.id, draftPanelId);
    assert.deepEqual(
      panels.get(draftPanelId)?.api.getParameters<Record<string, unknown>>(),
      {
        paneId: 'pane-attachment',
        workspaceId: 'workspace-1',
        chatId: 'chat_12345678',
        attachmentDraftId: draftInput.draftId,
        attachmentRefId: input.refId,
        attachmentName: input.displayName,
        attachmentMediaType: input.mediaType,
        attachmentSizeBytes: input.sizeBytes,
      },
    );

    promoteDraftAttachmentPanelsInPane(
      'pane-attachment',
      draftInput.draftId,
      'chat_12345678',
    );
    assert.equal(panels.has(draftPanelId), false);
    assert.equal(fakeApi.activePanel?.id, panelId);
    assert.deepEqual(
      panels.get(panelId)?.api.getParameters<Record<string, unknown>>(),
      {
        paneId: 'pane-attachment',
        workspaceId: 'workspace-1',
        chatId: 'chat_12345678',
        attachmentDraftId: undefined,
        attachmentRefId: input.refId,
        attachmentName: input.displayName,
        attachmentMediaType: input.mediaType,
        attachmentSizeBytes: input.sizeBytes,
      },
    );

    const newChatDraft = {
      ...input,
      draftId: 'draft_newchat12',
      refId: 'ref_newchat12',
      displayName: 'new-chat.png',
      mediaType: 'image/png',
    };
    assert.equal(openDraftAttachmentInPane('pane-attachment', newChatDraft), true);
    const newChatDraftPanelId = draftAttachmentPanelIdForRef(
      newChatDraft.draftId,
      newChatDraft.refId,
    );
    promoteDraftAttachmentPanelsInPane(
      'pane-attachment',
      newChatDraft.draftId,
      'chat_newchat12',
    );
    const newChatPanelId = attachmentPanelIdForRef('chat_newchat12', newChatDraft.refId);
    assert.equal(panels.has(newChatDraftPanelId), false);
    assert.equal(fakeApi.activePanel?.id, newChatPanelId);
    assert.deepEqual(
      panels.get(newChatPanelId)?.api.getParameters<Record<string, unknown>>(),
      {
        paneId: 'pane-attachment',
        workspaceId: 'workspace-1',
        chatId: 'chat_newchat12',
        attachmentDraftId: undefined,
        attachmentRefId: newChatDraft.refId,
        attachmentName: newChatDraft.displayName,
        attachmentMediaType: newChatDraft.mediaType,
        attachmentSizeBytes: newChatDraft.sizeBytes,
      },
    );
  } finally {
    setMiniDockApi('pane-attachment', null);
    paneState.removePaneState('pane-attachment');
    chatUi.flushChatUiPersistence();
  }
});
