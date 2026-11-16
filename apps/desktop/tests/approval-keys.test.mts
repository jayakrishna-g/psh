import assert from 'node:assert/strict';
import test from 'node:test';

import {
  approvalActionForKey,
  approvalAriaKeys,
  approvalBinding,
} from '../src/renderer/src/features/chat/components/chat-shell/approval-keys.ts';

const press = (key: string, mods: { meta?: boolean; ctrl?: boolean; shift?: boolean; alt?: boolean } = {}, extra: { repeat?: boolean; isComposing?: boolean } = {}) => ({
  key,
  metaKey: Boolean(mods.meta),
  ctrlKey: Boolean(mods.ctrl),
  shiftKey: Boolean(mods.shift),
  altKey: Boolean(mods.alt),
  repeat: Boolean(extra.repeat),
  isComposing: Boolean(extra.isComposing),
});

test('approval choices need the command modifier on each platform', () => {
  // macOS: Cmd.
  assert.equal(approvalActionForKey(press('Enter', { meta: true }), true), 'allow-once');
  assert.equal(approvalActionForKey(press('Enter', { meta: true, shift: true }), true), 'allow-project');
  assert.equal(approvalActionForKey(press('Backspace', { meta: true }), true), 'deny');
  assert.equal(approvalActionForKey(press('Enter', { ctrl: true }), true), null);
  // Windows and Linux: Ctrl.
  assert.equal(approvalActionForKey(press('Enter', { ctrl: true }), false), 'allow-once');
  assert.equal(approvalActionForKey(press('Enter', { ctrl: true, shift: true }), false), 'allow-project');
  assert.equal(approvalActionForKey(press('Backspace', { ctrl: true }), false), 'deny');
  assert.equal(approvalActionForKey(press('Enter', { meta: true }), false), null);
});

test('typing never decides an approval', () => {
  for (const isMac of [true, false]) {
    assert.equal(approvalActionForKey(press('Enter'), isMac), null);
    assert.equal(approvalActionForKey(press('Backspace'), isMac), null);
    assert.equal(approvalActionForKey(press('y'), isMac), null);
    assert.equal(approvalActionForKey(press('Escape'), isMac), null);
    // A chord with an extra modifier is someone else's shortcut.
    assert.equal(approvalActionForKey(press('Enter', { meta: isMac, ctrl: !isMac, alt: true }), isMac), null);
  }
  // Holding the keys does not approve twice; an IME composition is text.
  assert.equal(approvalActionForKey(press('Enter', { meta: true }, { repeat: true }), true), null);
  assert.equal(approvalActionForKey(press('Enter', { meta: true }, { isComposing: true }), true), null);
});

test('the keycaps and aria-keyshortcuts describe the same keys', () => {
  assert.deepEqual(approvalBinding('allow-project', true), { key: 'Enter', shift: true, meta: true });
  assert.deepEqual(approvalBinding('deny', false), { key: 'Backspace', ctrl: true });
  assert.equal(approvalAriaKeys('allow-once', true), 'Meta+Enter');
  assert.equal(approvalAriaKeys('allow-project', false), 'Control+Shift+Enter');
  assert.equal(approvalAriaKeys('deny', true), 'Meta+Backspace');
});
