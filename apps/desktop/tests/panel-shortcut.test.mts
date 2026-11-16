import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createChatSwitcherRelay,
  isChatSwitcherShortcut,
  isCloseActivePanelShortcut,
  isOpenNewPanelShortcut,
} from '../src/main/app/panel-shortcuts.ts';
import { forwardedKeyFromInput } from '../src/shared/forwarded-key.ts';

const input = (overrides: Partial<Parameters<typeof isCloseActivePanelShortcut>[0]> = {}) => ({
  type: 'keyDown',
  key: 'w',
  alt: false,
  shift: false,
  meta: false,
  control: false,
  ...overrides,
});

test('Cmd+W and Ctrl+W close the active panel', () => {
  assert.equal(isCloseActivePanelShortcut(input({ meta: true })), true);
  assert.equal(isCloseActivePanelShortcut(input({ control: true })), true);
});

test('modified and unrelated shortcuts remain available', () => {
  assert.equal(isCloseActivePanelShortcut(input({ meta: true, shift: true })), false);
  assert.equal(isCloseActivePanelShortcut(input({ control: true, alt: true })), false);
  assert.equal(isCloseActivePanelShortcut(input({ control: true, key: 'f' })), false);
  assert.equal(isCloseActivePanelShortcut(input({ control: true, type: 'keyUp' })), false);
});

test('Cmd+T and Ctrl+T open a new panel tab', () => {
  assert.equal(isOpenNewPanelShortcut(input({ meta: true, key: 't' })), true);
  assert.equal(isOpenNewPanelShortcut(input({ control: true, key: 'T' })), true);
});

test('modified and unrelated new-tab shortcuts remain available', () => {
  assert.equal(isOpenNewPanelShortcut(input({ meta: true, shift: true, key: 't' })), false);
  assert.equal(isOpenNewPanelShortcut(input({ control: true, alt: true, key: 't' })), false);
  assert.equal(isOpenNewPanelShortcut(input({ control: true, key: 'w' })), false);
  assert.equal(isOpenNewPanelShortcut(input({ control: true, key: 't', type: 'keyUp' })), false);
});

test('Ctrl+Tab from a focused page reaches the chat switcher, with its release', () => {
  const relay = createChatSwitcherRelay();
  const tab = input({ key: 'Tab', control: true });
  const pass = { forward: false, block: false };
  assert.equal(isChatSwitcherShortcut(tab), true);
  assert.equal(isChatSwitcherShortcut(input({ key: 'Tab', control: true, shift: true })), true);
  assert.equal(isChatSwitcherShortcut(input({ key: 'Tab', meta: true })), false, 'Cmd+Tab is the app switcher');
  assert.deepEqual(relay(input({ key: 'Escape' })), pass, 'nothing is taken before a switch');
  assert.deepEqual(relay(tab), { forward: true, block: true });
  assert.deepEqual(relay(input({ key: 'Escape', control: true })), { forward: true, block: true });
  assert.deepEqual(relay(input({ type: 'keyUp', key: 'Control' })), { forward: true, block: false }, 'the page still sees Ctrl come up');
  assert.deepEqual(relay(input({ key: 'Escape' })), pass, 'Escape is the page\'s again');
  // A switch that ended elsewhere: the next key without Ctrl ends the relay.
  relay(tab);
  assert.deepEqual(relay(input({ key: 'x' })), pass);
  assert.deepEqual(relay(input({ type: 'keyUp', key: 'Control' })), pass);

  assert.deepEqual(forwardedKeyFromInput({ ...tab, code: 'Tab' }), {
    type: 'keydown', key: 'Tab', code: 'Tab', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false,
  });
  assert.equal(forwardedKeyFromInput(input({ type: 'keyUp', key: 'Control' })).type, 'keyup');
});

test('a digit pressed mid-switch on a focused page is relayed too', () => {
  const relay = createChatSwitcherRelay();
  const digit = input({ key: '2', code: 'Digit2', control: true });
  assert.deepEqual(relay(digit), { forward: false, block: false }, 'not before a switch');
  relay(input({ key: 'Tab', control: true }));
  assert.deepEqual(relay(digit), { forward: true, block: true });
  assert.deepEqual(relay(input({ key: '5', code: 'Numpad5', control: true })), { forward: true, block: true });
  assert.deepEqual(relay(input({ key: 'a', code: 'KeyA', control: true })), { forward: false, block: false });
  assert.equal(forwardedKeyFromInput(digit).code, 'Digit2');
});
