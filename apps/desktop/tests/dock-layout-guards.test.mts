import assert from 'node:assert/strict';
import test from 'node:test';
import type { SerializedDockview } from 'dockview';

import {
  hasPanelComponent,
  sanitizeDockviewLayout,
} from '../src/renderer/src/chat-dock/dock-layout-guards.ts';
import * as guards from '../src/renderer/src/chat-dock/dock-layout-guards.ts';

function dockLayout(
  rootData: unknown[],
  panels: Record<string, unknown>,
  activeGroup?: string,
): SerializedDockview {
  return {
    grid: {
      root: {
        type: 'branch',
        data: rootData,
        size: 100,
      },
      width: 100,
      height: 100,
      orientation: 0,
    },
    panels: panels as SerializedDockview['panels'],
    activeGroup,
  } as SerializedDockview;
}

test('task panel migration tolerates malformed persisted layouts before validation', () => {
  for (const layout of [{}, { panels: null }, { panels: { 'tool-background': {} } },
    { grid: {}, panels: { 'tool-background': null } }]) {
    assert.doesNotThrow(() => sanitizeDockviewLayout(
      guards.normalizeTaskPanels(layout as unknown as SerializedDockview, 'Background tasks'), () => true,
    ));
  }
});

test('detached task tabs retain their active task through migration', () => {
  for (const field of ['floatingGroups', 'popoutGroups'] as const) {
    const layout = dockLayout([
      { type: 'leaf', data: { id: 'root-group', views: ['tool-plan', 'tool-monitor'], activeView: 'tool-plan' } },
    ], {
      'tool-plan': { id: 'tool-plan', contentComponent: 'tool-plan' },
      'tool-monitor': { id: 'tool-monitor', contentComponent: 'tool-monitor' },
      'tool-background': { id: 'tool-background', contentComponent: 'tool-background', params: { backgroundShellId: 'bg_2' } },
    }, 'detached-group');
    const detached = { data: { id: 'detached-group', views: ['tool-background'], activeView: 'tool-background' },
      position: { left: 10, top: 10, width: 400, height: 300 } };
    const input = { ...layout, [field]: [detached] } as SerializedDockview;
    const result = sanitizeDockviewLayout(guards.normalizeTaskPanels(input, 'Background tasks'), () => true)!;
    assert.equal(result.activeGroup, 'detached-group');
    assert.deepEqual(result[field]?.[0].data.views, ['tool-tasks']);
    assert.equal(result[field]?.[0].data.activeView, 'tool-tasks');
    assert.equal(result.panels['tool-tasks'].params?.taskId, 'bg_2');
    assert.equal(detached.data.activeView, 'tool-background', 'Stored input must stay unchanged');
  }
});

test('legacy background, subagent and monitor tabs restore as one Tasks tab with the selected task', () => {
  const layout = dockLayout([
    { type: 'leaf', data: { id: 'chat-group', views: ['chat'], activeView: 'chat' } },
    { type: 'leaf', data: { id: 'tool-group', views: ['tool-monitor', 'tool-plan', 'tool-background', 'tool-subagent'], activeView: 'tool-background' } },
  ], {
    chat: { id: 'chat', contentComponent: 'chat' },
    'tool-monitor': { id: 'tool-monitor', contentComponent: 'tool-monitor' },
    'tool-plan': { id: 'tool-plan', contentComponent: 'tool-plan' },
    'tool-background': { id: 'tool-background', contentComponent: 'tool-background', params: { backgroundShellId: 'bg_1' } },
    'tool-subagent': { id: 'tool-subagent', contentComponent: 'tool-subagent' },
  }, 'tool-group');
  const normalized = (guards as any).normalizeTaskPanels(layout, 'Tasks');
  const result = sanitizeDockviewLayout(normalized, () => true)!;
  assert.deepEqual(Object.keys(result.panels).sort(), ['chat', 'tool-plan', 'tool-tasks']);
  assert.equal(result.panels['tool-tasks'].params?.taskId, 'bg_1');
  assert.equal(result.panels['tool-tasks'].contentComponent, 'tool-tasks');
  assert.deepEqual((result.grid.root.data as any[])[1].data.views, ['tool-plan', 'tool-tasks']);
  assert.equal((result.grid.root.data as any[])[1].data.activeView, 'tool-tasks');
});

test('dock layout sanitizer removes empty and disallowed groups', () => {
  const layout = dockLayout(
    [
      { type: 'leaf', data: { id: 'group-empty', views: [] }, size: 20 },
      { type: 'leaf', data: { id: 'group-orphan', views: ['pane-orphan'], activeView: 'pane-orphan' }, size: 30 },
      { type: 'leaf', data: { id: 'group-valid', views: ['pane-valid'], activeView: 'pane-valid' }, size: 50 },
    ],
    {
      'pane-orphan': { id: 'pane-orphan', contentComponent: 'chat-pane' },
      'pane-valid': { id: 'pane-valid', contentComponent: 'chat-pane' },
    },
    'pane-orphan',
  );

  const sanitized = sanitizeDockviewLayout(
    layout,
    (panelId, panel) => panelId === 'pane-valid' && hasPanelComponent(panel, 'chat-pane'),
  );

  assert.ok(sanitized);
  const rootData = sanitized.grid.root.data as Array<{ data: { id: string; views: string[] } }>;
  assert.deepEqual(rootData.map((node) => node.data.id), ['group-valid']);
  assert.deepEqual(rootData[0]?.data.views, ['pane-valid']);
  assert.deepEqual(Object.keys(sanitized.panels), ['pane-valid']);
  assert.equal(sanitized.activeGroup, 'group-valid');
});

test('dock layout sanitizer returns null when no real panels remain', () => {
  const layout = dockLayout(
    [
      { type: 'leaf', data: { id: 'group-empty', views: [] }, size: 50 },
      { type: 'leaf', data: { id: 'group-invalid', views: ['pane-invalid'] }, size: 50 },
    ],
    {
      'pane-invalid': { id: 'pane-invalid', contentComponent: 'unknown' },
    },
  );

  assert.equal(sanitizeDockviewLayout(layout, () => false), null);
});

test('component guard accepts legacy panel state without component metadata', () => {
  assert.equal(hasPanelComponent({ id: 'pane-1' }, 'chat-pane'), true);
  assert.equal(hasPanelComponent({ id: 'pane-1', contentComponent: 'chat-pane' }, 'chat-pane'), true);
  assert.equal(hasPanelComponent({ id: 'pane-1', contentComponent: 'tool-git' }, 'chat-pane'), false);
});

test('restoring a layout into another pane re-points panel params at that pane', () => {
  // A mini-dock layout is persisted per chat, so reopening a chat in a
  // different pane restores panels still carrying the pane they were saved
  // under. Surfaces keyed by pane (the browser's native view is
  // `paneId::panelId`) would otherwise mount against the stale pane and re-key
  // once params catch up, stranding whatever the first key created.
  const layout = {
    grid: {
      root: {
        type: 'branch',
        data: [{ type: 'leaf', data: { views: ['tool-browser-a'], activeView: 'tool-browser-a' } }],
      },
      width: 100,
      height: 100,
      orientation: 'HORIZONTAL',
    },
    panels: {
      'tool-browser-a': {
        id: 'tool-browser-a',
        contentComponent: 'tool-browser',
        params: { paneId: 'pane-old', chatId: 'chat-1' },
      },
    },
  } as unknown as Parameters<typeof sanitizeDockviewLayout>[0];

  const sanitized = sanitizeDockviewLayout(layout, () => true, 'pane-new');

  const params = (sanitized?.panels['tool-browser-a'] as { params?: Record<string, unknown> })?.params;
  assert.equal(params?.paneId, 'pane-new');
  // Unrelated params must survive the rewrite.
  assert.equal(params?.chatId, 'chat-1');
});


test('nested tool restore retains the focused group while removing the old chat surface', () => {
  const layout = dockLayout([
    { type: 'leaf', data: { id: 'conversation', views: ['chat'] }, size: 40 },
    { type: 'branch', data: [
      { type: 'leaf', data: { id: 'editor-top', views: ['file-a'], activeView: 'file-a' }, size: 50 },
      { type: 'leaf', data: { id: 'editor-bottom', views: ['file-b'], activeView: 'file-b' }, size: 50 },
    ], size: 60 },
  ], { chat: { contentComponent: 'chat' }, 'file-a': { contentComponent: 'tool-file' }, 'file-b': { contentComponent: 'tool-file' } }, 'editor-bottom');
  const result = sanitizeDockviewLayout(layout, (id) => id !== 'chat');
  assert.equal(result?.activeGroup, 'editor-bottom');
  assert.deepEqual(Object.keys(result!.panels), ['file-a', 'file-b']);
  assert.equal(layout.activeGroup, 'editor-bottom');
  assert.ok(layout.panels.chat, 'migration must not mutate the stored layout');
});
