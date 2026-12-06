import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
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

const { activityBarClick, secondarySidebarViewFor } = await import(
  '../src/renderer/src/chat-dock/secondary-navigation-tools.ts'
);
const { dropRetiredSidebarState } = await import('../src/renderer/src/chat-dock/chat-ui-store.ts');
const { useSecondarySidebarStore } = await import('../src/renderer/src/chat-dock/secondary-sidebar-store.ts');

const source = (path: string) => readFileSync(new URL(`../src/renderer/src/${path}`, import.meta.url), 'utf8');
const locale = (name: string) => JSON.parse(readFileSync(new URL(`../../../packages/localization/renderer/${name}/chat.json`, import.meta.url), 'utf8'));

test('the navigator column is put away until asked for, then shows the view its activity bar picked', () => {
  assert.equal(useSecondarySidebarStore.getState().open, false, 'hidden by default');
  assert.equal(secondarySidebarViewFor({ open: false, selected: 'git' }), null);
  assert.equal(secondarySidebarViewFor({ open: true, selected: 'git' }), 'git');
  assert.equal(secondarySidebarViewFor({ open: true, selected: 'explorer' }), 'explorer');
});

test('putting it out or away is one choice on this machine', () => {
  const { setOpen } = useSecondarySidebarStore.getState();
  setOpen(true);
  assert.deepEqual(JSON.parse(stored.get('cairnly:renderer:secondary-sidebar:v1') ?? '{}').state, { open: true });
  setOpen(false);
  assert.equal(useSecondarySidebarStore.getState().open, false);
});

test('the rail and hover choices a chat kept are dropped', () => {
  const panels = {
    tucked: { activeTool: 'files', secondarySidebarAutoHide: true },
    railed: { activeTool: 'git', secondarySidebarOpen: false, secondarySidebarView: 'git' },
    plain: { activeTool: 'plan' },
  } as never;
  const next = dropRetiredSidebarState(panels) as Record<string, Record<string, unknown>>;
  assert.deepEqual(next.tucked, { activeTool: 'files' });
  assert.deepEqual(next.railed, { activeTool: 'git', secondarySidebarView: 'git' });
  assert.equal(next.plain, (panels as Record<string, unknown>).plain, 'untouched records are the same object');
  const clean = { only: { activeTool: 'plan' } } as never;
  assert.equal(dropRetiredSidebarState(clean), clean, 'nothing to drop returns the input');
});

test('an activity-bar icon shows its view; the active one puts the column away', () => {
  assert.deepEqual(activityBarClick(null, 'git'), { open: true, view: 'git' });
  assert.deepEqual(activityBarClick('explorer', 'git'), { open: true, view: 'git' });
  assert.deepEqual(activityBarClick('git', 'git'), { open: false });
  assert.equal(existsSync(new URL('../src/renderer/src/chat-dock/AutoHideSidebar.tsx', import.meta.url)), false);
  for (const name of ['en', 'zh-CN']) {
    const strings = locale(name);
    assert.ok(strings.side_panel_views, `${name} names the activity bar`);
    for (const key of ['pin_secondary_sidebar', 'auto_hide_secondary_sidebar', 'secondary_sidebar_hover_hint']) {
      assert.equal(strings[key], undefined, `${name} no longer has ${key}`);
    }
  }
});
