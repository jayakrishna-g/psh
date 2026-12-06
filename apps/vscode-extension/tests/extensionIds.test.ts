import test from 'node:test';
import assert from 'node:assert/strict';

import { cairnlyExtensionIdsForVariant } from '../src/extensionIds.js';

test('stable extension ids preserve the existing VS Code command and view names', () => {
  const ids = cairnlyExtensionIdsForVariant('prod');

  assert.equal(ids.viewContainerId, 'cairnly');
  assert.equal(ids.sidebarViewType, 'cairnly.sidebar');
  assert.equal(ids.runtimePanelViewType, 'cairnly.runtimeView');
  assert.equal(ids.mcpAppPanelViewType, 'cairnly.mcpApp');
  assert.equal(ids.commands.askCairnly, 'cairnly.askCairnly');
  assert.equal(ids.commands.restartRuntime, 'cairnly.restartRuntime');
});

test('beta extension ids are side-by-side with stable ids', () => {
  const stable = cairnlyExtensionIdsForVariant('prod');
  const beta = cairnlyExtensionIdsForVariant('beta');

  assert.equal(beta.viewContainerId, 'cairnlyBeta');
  assert.equal(beta.sidebarViewType, 'cairnlyBeta.sidebar');
  assert.equal(beta.runtimePanelViewType, 'cairnlyBeta.runtimeView');
  assert.equal(beta.mcpAppPanelViewType, 'cairnlyBeta.mcpApp');
  assert.equal(beta.commands.askCairnly, 'cairnlyBeta.askCairnly');
  assert.equal(beta.commands.restartRuntime, 'cairnlyBeta.restartRuntime');
  assert.notEqual(beta.sidebarViewType, stable.sidebarViewType);
  assert.notEqual(beta.commands.askCairnly, stable.commands.askCairnly);
});

test('beta extension package name also selects beta ids', () => {
  const beta = cairnlyExtensionIdsForVariant('prod', 'cairnly-vscode-extension-beta');

  assert.equal(beta.viewContainerId, 'cairnlyBeta');
  assert.equal(beta.sidebarViewType, 'cairnlyBeta.sidebar');
  assert.equal(beta.commands.askCairnly, 'cairnlyBeta.askCairnly');
});
