import assert from 'node:assert/strict';
import test from 'node:test';

import type { ChatEntry } from '../src/renderer/src/features/chat/lib/chat-entries.ts';
import {
  ChatSwitcherController,
  chatNumbers,
  digitOf,
  firstSwitchIndex,
  holdsSwitchModifiers,
  isHoldableBinding,
  stepSwitchIndex,
  switchStep,
} from '../src/renderer/src/features/command-palette/lib/chat-switch.ts';

const CTRL_TAB = { key: 'Tab', ctrl: true };

type Modifiers = Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>>;

const key = (name: string, modifiers: Modifiers = {}, code = '') => ({
  key: name,
  code,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  isComposing: false,
  target: null,
  prevented: false,
  preventDefault() {
    this.prevented = true;
  },
  stopImmediatePropagation() {},
  ...modifiers,
});

const row = (chatId: string, current = false): ChatEntry => ({
  workspaceId: 'ws', chatId, title: chatId, workspaceLabel: 'cairnly', current,
});

function harness(rows: ChatEntry[], binding: { key: string; ctrl?: boolean } = CTRL_TAB) {
  const opened: string[] = [];
  const timers: Array<() => void> = [];
  const controller = new ChatSwitcherController({
    binding: () => binding,
    rows: () => rows,
    open: (picked) => opened.push(picked.chatId),
    canStart: () => true,
    setTimer: (callback) => timers.push(callback),
    clearTimer: () => {},
  });
  return { controller, opened, reveal: () => timers.splice(0).forEach((callback) => callback()) };
}

test('Ctrl+Tab walks back through recent chats and Shift walks forward', () => {
  assert.equal(switchStep(key('Tab', { ctrlKey: true }), CTRL_TAB), 1);
  assert.equal(switchStep(key('Tab', { ctrlKey: true, shiftKey: true }), CTRL_TAB), -1);
  assert.equal(switchStep(key('Tab'), CTRL_TAB), null, 'plain Tab stays with focus navigation');
  assert.equal(switchStep(key('Tab', { metaKey: true }), CTRL_TAB), null, 'Cmd+Tab belongs to macOS');
  assert.equal(switchStep(key('Tab', { ctrlKey: true, altKey: true }), CTRL_TAB), null);
  // A rebinding that includes Shift has no reverse.
  const shifted = { key: 'e', meta: true, shift: true };
  assert.equal(switchStep(key('E', { metaKey: true, shiftKey: true }), shifted), 1);
  assert.equal(switchStep(key('e', { metaKey: true }), shifted), null);

  assert.equal(holdsSwitchModifiers(key('Control'), CTRL_TAB), false);
  assert.equal(holdsSwitchModifiers(key('Shift', { ctrlKey: true }), CTRL_TAB), true);
  assert.equal(isHoldableBinding(CTRL_TAB), true);
  assert.equal(isHoldableBinding({ key: 'F6' }), false);
});

test('the highlight starts on the chat before this one, and wraps', () => {
  assert.equal(firstSwitchIndex(3, true, 1), 1);
  assert.equal(firstSwitchIndex(3, true, -1), 2, 'walking forward starts at the oldest');
  assert.equal(firstSwitchIndex(3, false, 1), 0, 'with no chat open, the most recent');
  assert.equal(firstSwitchIndex(1, true, 1), null, 'nothing else to switch to');
  assert.equal(firstSwitchIndex(0, false, 1), null);
  assert.equal(stepSwitchIndex(2, 3, 1), 0);
  assert.equal(stepSwitchIndex(0, 3, -1), 2);
});

test('a tap flips to the previous chat without showing the list', () => {
  const { controller, opened } = harness([row('a', true), row('b'), row('c')]);
  const press = key('Tab', { ctrlKey: true });
  controller.handleKeyDown(press);
  assert.equal(press.prevented, true);
  assert.equal(controller.getSnapshot()?.visible, false, 'too quick to show');
  controller.handleKeyUp(key('Control'));
  assert.deepEqual(opened, ['b']);
  assert.equal(controller.getSnapshot(), null);
});

test('holding Ctrl walks further back and letting go opens the pick', () => {
  const { controller, opened, reveal } = harness([row('a', true), row('b'), row('c')]);
  controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  reveal();
  assert.equal(controller.getSnapshot()?.visible, true);
  controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  assert.equal(controller.getSnapshot()?.index, 2);
  controller.handleKeyUp(key('Tab', { ctrlKey: true }));
  assert.deepEqual(opened, [], 'releasing Tab alone picks nothing');
  controller.handleKeyDown(key('Tab', { ctrlKey: true, shiftKey: true }));
  controller.handleKeyDown(key('ArrowDown', { ctrlKey: true }));
  assert.equal(controller.getSnapshot()?.index, 2, 'Shift walks forward, arrows step too');
  controller.handleKeyUp(key('Control'));
  assert.deepEqual(opened, ['c']);
});

test('Escape, a blur, or landing back on this chat opens nothing', () => {
  const { controller, opened } = harness([row('a', true), row('b')]);
  const escape = key('Escape', { ctrlKey: true });
  controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  controller.handleKeyDown(escape);
  assert.equal(escape.prevented, true, 'Escape cancels the switch, not whatever is beneath');
  assert.equal(controller.getSnapshot(), null);
  controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  controller.handleBlur();
  assert.equal(controller.getSnapshot(), null);
  controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  controller.handleKeyUp(key('Control'));
  assert.deepEqual(opened, []);
});

test('a missed release picks on the next key, and the mouse can pick', () => {
  const { controller, opened } = harness([row('a', true), row('b'), row('c')]);
  controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  controller.handleKeyDown(key('x'));
  assert.deepEqual(opened, ['b']);
  controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  controller.highlight(2);
  controller.pick(2);
  assert.deepEqual(opened, ['b', 'c']);
});

test('a switch never starts where it must not, and a plain binding switches at once', () => {
  const lone = harness([row('a', true)]);
  lone.controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  assert.equal(lone.controller.getSnapshot(), null, 'nothing recent but this chat');

  const recording = new ChatSwitcherController({
    binding: () => CTRL_TAB,
    rows: () => [row('a', true), row('b')],
    open: () => assert.fail('must not open'),
    canStart: () => false,
  });
  const press = key('Tab', { ctrlKey: true });
  recording.handleKeyDown(press);
  assert.equal(press.prevented, false, 'the keys stay with whoever is recording');
  assert.equal(recording.getSnapshot(), null);

  const plain = harness([row('a', true), row('b')], { key: 'F6' });
  plain.controller.handleKeyDown(key('F6'));
  assert.deepEqual(plain.opened, ['b']);
  assert.equal(plain.controller.getSnapshot(), null);
});

test('the palette hears once when a held switch starts, before it shows', () => {
  let starts = 0;
  const controller = new ChatSwitcherController({
    binding: () => CTRL_TAB,
    rows: () => [row('a', true), row('b'), row('c')],
    open: () => {},
    canStart: () => true,
    onStart: () => {
      starts += 1;
    },
    setTimer: () => 0,
    clearTimer: () => {},
  });
  controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  assert.equal(starts, 1, 'once per switch, not per step');
  assert.equal(controller.getSnapshot()?.visible, false);
});

test('chats are numbered 1–9 down the list, skipping the one on screen', () => {
  assert.deepEqual(chatNumbers([row('a', true), row('b'), row('c')]), [null, 1, 2]);
  assert.deepEqual(chatNumbers([row('b'), row('a', true), row('c')]), [1, null, 2]);
  const many = Array.from({ length: 11 }, (_, index) => row(`c${index}`));
  assert.deepEqual(chatNumbers(many).slice(8), [9, null, null], 'nothing past nine');

  assert.equal(digitOf({ code: 'Digit3' }), 3);
  assert.equal(digitOf({ code: 'Numpad7' }), 7);
  assert.equal(digitOf({ code: 'Digit0' }), null);
  assert.equal(digitOf({ code: 'KeyA' }), null);
  assert.equal(digitOf({}), null);
});

test('a number key opens its chat straight away during a held switch', () => {
  const { controller, opened } = harness([row('a', true), row('b'), row('c'), row('d')]);
  controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  const two = key('2', { ctrlKey: true }, 'Digit2');
  controller.handleKeyDown(two);
  assert.equal(two.prevented, true);
  assert.deepEqual(opened, ['c'], '2 is the second chat after the one on screen');
  assert.equal(controller.getSnapshot(), null);

  // The physical key counts: Shift or Option turn `key` into a symbol.
  controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  controller.handleKeyDown(key('#', { ctrlKey: true, shiftKey: true }, 'Digit3'));
  assert.deepEqual(opened, ['c', 'd']);

  // A number with no chat does nothing, and the switch carries on.
  controller.handleKeyDown(key('Tab', { ctrlKey: true }));
  controller.handleKeyDown(key('8', { ctrlKey: true }, 'Digit8'));
  assert.notEqual(controller.getSnapshot(), null);
  controller.handleKeyUp(key('Control'));
  assert.deepEqual(opened, ['c', 'd', 'b']);

  // Without a switch, Ctrl+digit is left alone.
  const idle = key('1', { ctrlKey: true }, 'Digit1');
  controller.handleKeyDown(idle);
  assert.equal(idle.prevented, false);
});
