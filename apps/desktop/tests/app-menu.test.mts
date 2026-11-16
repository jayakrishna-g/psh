import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseAppMenuState,
} from '../src/shared/app-menu.ts';
import { isSettingsSection, SETTINGS_SECTIONS, settingsPath } from '../src/shared/settings-sections.ts';

test('the menu follows what the window reports, and only well-formed reports', () => {
  assert.deepEqual(parseAppMenuState({ themeMode: 'system' }), { themeMode: 'system', accelerators: {} });
  assert.deepEqual(
    parseAppMenuState({
      themeMode: 'dark',
      accelerators: {
        'sidebar.toggle': 'Command+B',
        'terminal.toggle': 'Control+`',
        'history.back': 'Alt+Left',
        'git.toggle': 'Control+Shift+G; rm -rf',
        'palette.files': 'Super+P',
      },
    }),
    // Unknown commands and malformed accelerators are dropped.
    { themeMode: 'dark', accelerators: { 'sidebar.toggle': 'Command+B', 'terminal.toggle': 'Control+`', 'palette.files': 'Super+P' } },
  );
  assert.equal(parseAppMenuState({ themeMode: 'sepia', accelerators: {} }), null);
  assert.equal(parseAppMenuState('dark'), null);
});

test('Settings opens at a section through a routed query', () => {
  assert.equal(settingsPath(), '/settings');
  assert.equal(settingsPath('recycle-bin'), '/settings?section=recycle-bin');
  assert.equal(isSettingsSection('appearance'), true);
  assert.equal(isSettingsSection('file'), false);
  assert.ok(SETTINGS_SECTIONS.includes('shortcuts'));
});
