import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { build } from 'esbuild';

const storageKey = 'cairnly:renderer:shortcuts:v1';
const compiled = await build({
  entryPoints: [fileURLToPath(new URL('../src/renderer/src/features/settings/lib/shortcuts-store.ts', import.meta.url))],
  bundle: true, platform: 'node', format: 'cjs', write: false,
  define: { 'process.env.NODE_ENV': '"test"' },
});

function loadStore(platform: string, saved?: { version: number; map: Record<string, unknown> }) {
  // Isolate platform and persisted preferences, not the real Zustand store.
  const storage = new Map<string, string>();
  if (saved) storage.set(storageKey, JSON.stringify({ state: { map: saved.map }, version: saved.version }));
  const module = { exports: {} as typeof import('../src/renderer/src/features/settings/lib/shortcuts-store.ts') };
  runInNewContext(compiled.outputFiles[0].text, {
    module, exports: module.exports, navigator: { platform }, console,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
  return {
    ...module.exports,
    saved: () => JSON.parse(storage.get(storageKey) ?? 'null'),
  };
}

function keyEvent(key: string, modifiers: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return { key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...modifiers } as KeyboardEvent;
}

for (const [platform, primary] of [
  ['MacIntel', { metaKey: true }],
  ['Win32', { ctrlKey: true }],
  ['Linux x86_64', { ctrlKey: true }],
] as const) {
  test(`${platform}: Space arrows work, leave Ctrl+Tab free and do not conflict with other shortcuts`, () => {
    const { shortcutsManager } = loadStore(platform);
    const next = keyEvent('ArrowRight', { ...primary, altKey: true });
    const previous = keyEvent('ArrowLeft', { ...primary, altKey: true });
    assert.equal(shortcutsManager.matches('space.next', next), true);
    assert.equal(shortcutsManager.matches('space.previous', previous), true);
    assert.equal(shortcutsManager.matches('space.next', previous), false);
    assert.equal(shortcutsManager.matches('space.previous', next), false);
    assert.equal(shortcutsManager.matches('space.next', { ...next, altKey: false } as KeyboardEvent), false);
    assert.equal(shortcutsManager.matches('space.next', { ...next, shiftKey: true } as KeyboardEvent), false);
    assert.equal(shortcutsManager.matches('space.next', keyEvent('ArrowRight', { altKey: true })), false);
    for (const action of Object.keys(shortcutsManager.getSnapshot()) as Array<keyof ReturnType<typeof shortcutsManager.getSnapshot>>) {
      assert.equal(shortcutsManager.matches(action, keyEvent('Tab', { ctrlKey: true })), action === 'chat.switch');
      assert.equal(shortcutsManager.matches(action, keyEvent('Tab', { ctrlKey: true, shiftKey: true })), false);
      if (action !== 'space.next') assert.equal(shortcutsManager.matches(action, next), false);
      if (action !== 'space.previous') assert.equal(shortcutsManager.matches(action, previous), false);
    }
  });

  test(`${platform}: Space shortcut labels display arrow glyphs`, () => {
    const { formatBinding } = loadStore(platform);
    const binding = platform === 'MacIntel' ? { meta: true, alt: true } : { ctrl: true, alt: true };
    assert.equal(formatBinding({ key: 'ArrowRight', ...binding }), platform === 'MacIntel' ? '⌥⌘→' : 'Ctrl+Alt+→');
    assert.equal(formatBinding({ key: 'ArrowLeft', ...binding }), platform === 'MacIntel' ? '⌥⌘←' : 'Ctrl+Alt+←');
  });

  test(`${platform}: saved legacy defaults migrate without changing other shortcuts`, () => {
    const { shortcutsManager, saved } = loadStore(platform, {
      version: 1,
      map: {
        'space.next': { key: 'Tab', ctrl: true },
        'space.previous': { key: 'tAB', ctrl: true, shift: true },
        'chat.new': { key: 'j', ctrl: true, shift: true },
      },
    });
    assert.equal(shortcutsManager.matches('space.next', keyEvent('ArrowRight', { ...primary, altKey: true })), true);
    assert.equal(shortcutsManager.matches('space.previous', keyEvent('ArrowLeft', { ...primary, altKey: true })), true);
    assert.equal(shortcutsManager.matches('space.next', keyEvent('Tab', { ctrlKey: true })), false);
    assert.equal(shortcutsManager.matches('space.previous', keyEvent('Tab', { ctrlKey: true, shiftKey: true })), false);
    assert.equal(shortcutsManager.matches('chat.new', keyEvent('J', { ctrlKey: true, shiftKey: true })), true);
    assert.equal(saved().version, 3);
    assert.equal(saved().state.map['chat.new'].key, 'j');
  });
}

test('customized Space shortcuts survive the migration and reset to the new defaults', () => {
  const { shortcutsManager } = loadStore('MacIntel', {
    version: 1,
    map: { 'space.next': { key: 'j', ctrl: true }, 'space.previous': { key: 'k', ctrl: true } },
  });
  assert.equal(shortcutsManager.matches('space.next', keyEvent('j', { ctrlKey: true })), true);
  assert.equal(shortcutsManager.matches('space.previous', keyEvent('k', { ctrlKey: true })), true);
  shortcutsManager.reset('space.next');
  assert.equal(shortcutsManager.matches('space.next', keyEvent('ArrowRight', { metaKey: true, altKey: true })), true);
  assert.equal(shortcutsManager.matches('space.previous', keyEvent('k', { ctrlKey: true })), true);
  shortcutsManager.set('space.next', { key: 'l', ctrl: true });
  assert.equal(shortcutsManager.matches('space.next', keyEvent('l', { ctrlKey: true })), true);
  shortcutsManager.resetAll();
  assert.equal(shortcutsManager.matches('space.next', keyEvent('ArrowRight', { metaKey: true, altKey: true })), true);
  assert.equal(shortcutsManager.matches('space.previous', keyEvent('ArrowLeft', { metaKey: true, altKey: true })), true);
});

test('migration only replaces exact legacy defaults, independently for each Space action', () => {
  const { shortcutsManager } = loadStore('MacIntel', {
    version: 1,
    map: { 'space.next': { key: 'Tab', ctrl: true }, 'space.previous': { key: 'Tab', ctrl: true, shift: true, alt: true } },
  });
  assert.equal(shortcutsManager.matches('space.next', keyEvent('ArrowRight', { metaKey: true, altKey: true })), true);
  assert.equal(shortcutsManager.matches('space.previous', keyEvent('Tab', { ctrlKey: true, shiftKey: true, altKey: true })), true);
});

test('deliberately customized Ctrl+Tab bindings in the new preference version remain available', () => {
  const { shortcutsManager } = loadStore('MacIntel', {
    version: 2,
    map: { 'space.next': { key: 'Tab', ctrl: true }, 'space.previous': { key: 'Tab', ctrl: true, shift: true } },
  });
  assert.equal(shortcutsManager.matches('space.next', keyEvent('Tab', { ctrlKey: true })), true);
  assert.equal(shortcutsManager.matches('space.previous', keyEvent('Tab', { ctrlKey: true, shiftKey: true })), true);
});

test('missing or malformed Space preferences fall back to the new defaults', () => {
  for (const map of [{}, { 'space.next': null, 'space.previous': { key: '' } }]) {
    const { shortcutsManager } = loadStore('Win32', { version: 1, map });
    assert.equal(shortcutsManager.matches('space.next', keyEvent('ArrowRight', { ctrlKey: true, altKey: true })), true);
    assert.equal(shortcutsManager.matches('space.previous', keyEvent('ArrowLeft', { ctrlKey: true, altKey: true })), true);
  }
});

test('version-two Spaces installs migrate old platform defaults while retaining customized Space bindings', () => {
  const { shortcutsManager, saved } = loadStore('Win32', {
    version: 2,
    map: {
      'sidebar.toggle': { key: 'b', meta: true },
      'terminal.toggle': { key: '`', meta: true },
      'history.back': { key: '[', meta: true },
      'space.next': { key: 'ArrowRight', ctrl: true, alt: true },
      'space.previous': { key: 'k', ctrl: true, alt: true },
      'chat.new': { key: 'j', ctrl: true },
    },
  });
  assert.equal(shortcutsManager.matches('sidebar.toggle', keyEvent('b', { ctrlKey: true })), true);
  assert.equal(shortcutsManager.matches('terminal.toggle', keyEvent('`', { ctrlKey: true })), true);
  assert.equal(shortcutsManager.matches('history.back', keyEvent('ArrowLeft', { altKey: true })), true);
  assert.equal(shortcutsManager.matches('space.previous', keyEvent('k', { ctrlKey: true, altKey: true })), true);
  assert.equal(shortcutsManager.matches('chat.new', keyEvent('j', { ctrlKey: true })), true);
  assert.equal(saved().version, 3);
});

test('version-two master installs keep deliberate Cmd-only custom bindings', () => {
  const { shortcutsManager } = loadStore('Win32', {
    version: 2,
    map: { 'sidebar.toggle': { key: 'b', meta: true } },
  });
  assert.equal(shortcutsManager.matches('sidebar.toggle', keyEvent('b', { metaKey: true })), true);
  assert.equal(shortcutsManager.matches('space.next', keyEvent('ArrowRight', { ctrlKey: true, altKey: true })), true);
});
