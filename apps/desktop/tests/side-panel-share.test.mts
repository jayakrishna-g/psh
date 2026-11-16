import assert from 'node:assert/strict';
import test from 'node:test';

const { DEFAULT_SIDE_PANEL_SHARE, sidePanelShare } = await import(
  '../src/renderer/src/chat-dock/side-panel-share.ts'
);

const GOLDEN_RATIO = (1 + Math.sqrt(5)) / 2;

test('the side panel opens at the inverse golden section, the tools taking 61.8%', () => {
  assert.ok(Math.abs(DEFAULT_SIDE_PANEL_SHARE - 0.618) < 0.001, `${DEFAULT_SIDE_PANEL_SHARE}`);
  const chatShare = 1 - DEFAULT_SIDE_PANEL_SHARE;
  assert.ok(Math.abs(DEFAULT_SIDE_PANEL_SHARE / chatShare - GOLDEN_RATIO) < 1e-9);
});

test('a chat keeps the side panel width it last had, within bounds', () => {
  assert.equal(sidePanelShare(undefined), DEFAULT_SIDE_PANEL_SHARE);
  assert.equal(sidePanelShare(0.5), 0.5);
  assert.equal(sidePanelShare(0.1), 0.25);
  assert.equal(sidePanelShare(0.95), 0.8);
});
