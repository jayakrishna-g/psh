import assert from 'node:assert/strict';
import test from 'node:test';

// A map saved by a build that had no side-panel shortcuts yet, with one
// binding the user chose. Seeded before the store module loads, as on launch.
const storage = new Map<string, string>();
storage.set('cairnly:renderer:shortcuts:v1', JSON.stringify({
  version: 3,
  state: {
    map: {
      'sidebar.toggle': { key: 'b', ctrl: true, alt: true },
      'terminal.toggle': { key: '`', ctrl: true },
    },
  },
}));
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
});

const { DEFAULT_SHORTCUTS, shortcutsManager } = await import(
  '../src/renderer/src/features/settings/lib/shortcuts-store.ts'
);

test('a saved map gains the side-panel shortcuts and keeps the user\'s own bindings', () => {
  const map = shortcutsManager.getSnapshot();
  assert.deepEqual(map['dock.toggle'], DEFAULT_SHORTCUTS['dock.toggle']);
  assert.deepEqual(map['files.toggle'], DEFAULT_SHORTCUTS['files.toggle']);
  assert.deepEqual(map['sidebar.toggle'], { key: 'b', meta: false, ctrl: true, shift: false, alt: true });
  // Every action has a binding, whatever the saved map left out.
  for (const id of Object.keys(DEFAULT_SHORTCUTS)) assert.ok(map[id as keyof typeof map]?.key, id);
});
