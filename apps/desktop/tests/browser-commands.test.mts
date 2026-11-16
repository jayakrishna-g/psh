import assert from 'node:assert/strict';
import test from 'node:test';
import { browserCommandForInput } from '../src/shared/browser-commands.ts';
const input = (key: string, extra: Record<string, unknown> = {}) => ({
  type: 'keyDown',
  key,
  meta: true,
  control: false,
  alt: false,
  shift: false,
  ...extra,
});
test('macOS browser shortcuts preserve hide-app and route page zoom and bookmarks', () => {
  assert.equal(browserCommandForInput(input('h'), 'darwin'), null);
  assert.equal(browserCommandForInput(input('y'), 'darwin'), 'history');
  assert.equal(browserCommandForInput(input('l'), 'darwin'), 'address');
  assert.equal(browserCommandForInput(input('d'), 'darwin'), 'bookmark');
  assert.equal(browserCommandForInput(input('='), 'darwin'), 'zoom-in');
  assert.equal(
    browserCommandForInput(input('+', { shift: true }), 'darwin'),
    'zoom-in',
  );
  assert.equal(browserCommandForInput(input('-', {}), 'darwin'), 'zoom-out');
  assert.equal(browserCommandForInput(input('0'), 'darwin'), 'zoom-reset');
  assert.equal(
    browserCommandForInput(input('b', { shift: true }), 'darwin'),
    'toggle-bookmarks',
  );
});
test('Windows and Linux use Ctrl for browser commands', () => {
  assert.equal(
    browserCommandForInput(input('h', { meta: false, control: true }), 'win32'),
    'history',
  );
  assert.equal(
    browserCommandForInput(input('t', { meta: false, control: true }), 'linux'),
    'new-tab',
  );
  assert.equal(
    browserCommandForInput(input('f', { meta: false, control: true }), 'linux'),
    'find',
  );
  assert.equal(
    browserCommandForInput(input('r', { meta: false, control: true }), 'win32'),
    'reload',
  );
  assert.equal(browserCommandForInput(input('l'), 'win32'), null);
});
test('typing, composition, alt modifiers and key release are not browser commands', () => {
  assert.equal(
    browserCommandForInput(input('l', { meta: false }), 'darwin'),
    null,
  );
  assert.equal(
    browserCommandForInput(input('l', { alt: true }), 'darwin'),
    null,
  );
  assert.equal(
    browserCommandForInput(input('l', { isComposing: true }), 'darwin'),
    null,
  );
  assert.equal(
    browserCommandForInput(input('l', { type: 'keyUp' }), 'darwin'),
    null,
  );
  assert.equal(
    browserCommandForInput(input('l', { shift: true }), 'darwin'),
    null,
  );
});
