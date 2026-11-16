import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
});

const {
  ACTION_LABEL_KEYS,
  bindingKeys,
  defaultShortcutsFor,
  formatBinding,
  migrateShortcutMap,
} = await import('../src/renderer/src/features/settings/lib/shortcuts-store.ts');

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const shown = (isMac: boolean) => Object.fromEntries(
  Object.entries(defaultShortcutsFor(isMac)).map(([id, binding]) => [id, formatBinding(binding, isMac)]),
);

test('the defaults follow VS Code on macOS and elsewhere', () => {
  assert.deepEqual(shown(true), {
    'sidebar.toggle': '⌘B',
    'terminal.toggle': '⌃`',
    'git.toggle': '⌃⇧G',
    'files.toggle': '⇧⌘E',
    'dock.toggle': '⌘J',
    'palette.open': '⌘K',
    'palette.files': '⌘P',
    'palette.commands': '⇧⌘P',
    'chat.new': '⌘N',
    'chat.switch': '⌃⇥',
    'space.next': '⌥⌘→',
    'space.previous': '⌥⌘←',
    'history.back': '⌃-',
    'history.forward': '⌃⇧-',
  });
  assert.deepEqual(shown(false), {
    'sidebar.toggle': 'Ctrl+B',
    'terminal.toggle': 'Ctrl+`',
    'git.toggle': 'Ctrl+Shift+G',
    'files.toggle': 'Ctrl+Shift+E',
    'dock.toggle': 'Ctrl+J',
    'palette.open': 'Ctrl+K',
    'palette.files': 'Ctrl+P',
    'palette.commands': 'Ctrl+Shift+P',
    'chat.new': 'Ctrl+N',
    'chat.switch': 'Ctrl+Tab',
    'space.next': 'Ctrl+Alt+→',
    'space.previous': 'Ctrl+Alt+←',
    'history.back': 'Alt+←',
    'history.forward': 'Alt+→',
  });
});

test('no default leans on the Windows key, and no two actions share a binding', () => {
  for (const isMac of [true, false]) {
    const defaults = Object.values(defaultShortcutsFor(isMac));
    if (!isMac) assert.ok(defaults.every((binding) => !binding.meta), 'Windows keeps Win+… for itself');
    const labels = defaults.map((binding) => formatBinding(binding, isMac));
    assert.equal(new Set(labels).size, labels.length);
  }
  assert.deepEqual(Object.keys(defaultShortcutsFor(false)).sort(), Object.keys(ACTION_LABEL_KEYS).sort());
});

test('saved bindings still on the old defaults move to the new ones; chosen ones stay', () => {
  const windowsV1 = {
    'sidebar.toggle': { key: 'b', meta: true },
    'terminal.toggle': { key: '`', meta: true },
    'git.toggle': { key: 'g', meta: true, shift: true },
    'palette.open': { key: 'k', ctrl: true },
    'chat.new': { key: 'N', meta: true, ctrl: false, shift: false, alt: false },
    'history.back': { key: '[', meta: true },
    // Chosen by the user: kept.
    'history.forward': { key: 'l', ctrl: true, alt: true },
    'palette.files': { key: 'o', ctrl: true },
  };
  const migrated = migrateShortcutMap(windowsV1, 1, false);
  const defaults = defaultShortcutsFor(false);

  for (const id of ['sidebar.toggle', 'terminal.toggle', 'git.toggle', 'chat.new', 'history.back'] as const) {
    assert.deepEqual(migrated[id], defaults[id], id);
  }
  assert.deepEqual(migrated['history.forward'], { key: 'l', ctrl: true, alt: true });
  assert.deepEqual(migrated['palette.files'], { key: 'o', ctrl: true });
  // Unsaved actions take the current default.
  assert.deepEqual(migrated['files.toggle'], defaults['files.toggle']);
  // A map already on version 2 is left as saved.
  assert.deepEqual(migrateShortcutMap(windowsV1, 2, false), windowsV1);
  assert.deepEqual(migrateShortcutMap(undefined, 1, true), defaultShortcutsFor(true));
});

test('keys read as their keycaps', () => {
  assert.deepEqual(bindingKeys({ key: 'p', ctrl: true, shift: true }, false), ['Ctrl', 'Shift', 'P']);
  assert.deepEqual(bindingKeys({ key: 'p', meta: true, shift: true }, true), ['⇧', '⌘', 'P']);
  assert.deepEqual(bindingKeys({ key: 'ArrowLeft', alt: true }, false), ['Alt', '←']);
  assert.deepEqual(bindingKeys({ key: '_', ctrl: true, shift: true }, true), ['⌃', '⇧', '-']);
  assert.deepEqual(bindingKeys({ key: 'Tab', ctrl: true }, false), ['Ctrl', 'Tab']);
});

test('tooltips name the shortcut as bound, not a hard-coded ⌘', () => {
  for (const lang of ['en', 'zh-CN']) {
    const copy = JSON.parse(source(`../../../packages/localization/renderer/${lang}/sidebar.json`));
    for (const key of ['search_tooltip', 'back_button', 'forward_button']) {
      assert.match(copy[key], /\{\{shortcut\}\}/, `${lang} ${key}`);
      assert.doesNotMatch(copy[key], /⌘/, `${lang} ${key}`);
    }
  }
});

test('the app menu shows each View shortcut as an accelerator the menu accepts', async () => {
  const { toAccelerator } = await import('../src/renderer/src/features/settings/lib/shortcuts-store.ts');
  const { parseAppMenuState, VIEW_MENU_COMMANDS } = await import('../src/shared/app-menu.ts');
  const accelerators = (isMac: boolean) => {
    const defaults = defaultShortcutsFor(isMac);
    return Object.fromEntries(
      VIEW_MENU_COMMANDS.filter((command) => command in defaults)
        .map((command) => [command, toAccelerator(defaults[command as keyof typeof defaults], isMac)]),
    );
  };
  assert.deepEqual(accelerators(true), {
    'palette.open': 'Command+K',
    'palette.files': 'Command+P',
    'palette.commands': 'Command+Shift+P',
    'sidebar.toggle': 'Command+B',
    'terminal.toggle': 'Control+`',
    'git.toggle': 'Control+Shift+G',
    'files.toggle': 'Command+Shift+E',
    'dock.toggle': 'Command+J',
  });
  assert.deepEqual(accelerators(false), {
    'palette.open': 'Control+K',
    'palette.files': 'Control+P',
    'palette.commands': 'Control+Shift+P',
    'sidebar.toggle': 'Control+B',
    'terminal.toggle': 'Control+`',
    'git.toggle': 'Control+Shift+G',
    'files.toggle': 'Control+Shift+E',
    'dock.toggle': 'Control+J',
  });
  // Every one survives the menu's own check.
  for (const isMac of [true, false]) {
    const state = parseAppMenuState({ themeMode: 'light', accelerators: accelerators(isMac) });
    assert.deepEqual(state?.accelerators, accelerators(isMac));
  }
  assert.equal(toAccelerator({ key: 'ArrowLeft', alt: true }, false), 'Alt+Left');
  assert.equal(toAccelerator({ key: '_', ctrl: true, shift: true }, true), 'Control+Shift+-');
  assert.equal(toAccelerator({ key: 'é', ctrl: true }, false), null);
});

test('one press runs an action once, whether the page or the menu sees it first', async () => {
  const { claimShortcutAction } = await import('../src/renderer/src/features/settings/lib/shortcuts-store.ts');
  assert.equal(claimShortcutAction('sidebar.toggle', 1_000), true);
  assert.equal(claimShortcutAction('sidebar.toggle', 1_050), false);
  assert.equal(claimShortcutAction('terminal.toggle', 1_050), true);
  assert.equal(claimShortcutAction('sidebar.toggle', 1_200), true);
});
