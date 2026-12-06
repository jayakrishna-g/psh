import assert from 'node:assert/strict';
import test from 'node:test';

import {
  macQuitActionForResponse,
  macQuitChoiceOptions,
} from '../src/main/app/mac-quit-choice.ts';

test('macOS quit can retain a discoverable background host when the tray exists', () => {
  const options = macQuitChoiceOptions('Cairnly', true);

  assert.deepEqual(options.buttons, [
    'Keep Running in Background',
    'Quit Completely',
    'Cancel',
  ]);
  assert.equal(options.defaultId, 0);
  assert.equal(options.cancelId, 2);
  assert.equal(macQuitActionForResponse(0, true), 'keep-running');
  assert.equal(macQuitActionForResponse(1, true), 'quit');
  assert.equal(macQuitActionForResponse(2, true), 'cancel');
});

test('macOS quit fails safe when no tray can make a background host discoverable', () => {
  const options = macQuitChoiceOptions('Cairnly', false);

  assert.deepEqual(options.buttons, ['Quit Completely', 'Cancel']);
  assert.equal(options.defaultId, 1);
  assert.equal(options.cancelId, 1);
  assert.match(options.detail ?? '', /menu bar icon is unavailable/);
  assert.equal(macQuitActionForResponse(0, false), 'quit');
  assert.equal(macQuitActionForResponse(1, false), 'cancel');
});
