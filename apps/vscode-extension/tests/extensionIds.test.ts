import test from 'node:test';
import assert from 'node:assert/strict';

import { pshExtensionIdsForVariant } from '../src/extensionIds.js';

test('stable extension ids preserve the existing VS Code command and view names', () => {
  const ids = pshExtensionIdsForVariant('prod');

  assert.equal(ids.viewContainerId, 'psh');
  assert.equal(ids.sidebarViewType, 'psh.sidebar');
  assert.equal(ids.runtimePanelViewType, 'psh.runtimeView');
  assert.equal(ids.mcpAppPanelViewType, 'psh.mcpApp');
  assert.equal(ids.commands.askPsh, 'psh.askPsh');
  assert.equal(ids.commands.restartRuntime, 'psh.restartRuntime');
});

test('beta extension ids are side-by-side with stable ids', () => {
  const stable = pshExtensionIdsForVariant('prod');
  const beta = pshExtensionIdsForVariant('beta');

  assert.equal(beta.viewContainerId, 'pshBeta');
  assert.equal(beta.sidebarViewType, 'pshBeta.sidebar');
  assert.equal(beta.runtimePanelViewType, 'pshBeta.runtimeView');
  assert.equal(beta.mcpAppPanelViewType, 'pshBeta.mcpApp');
  assert.equal(beta.commands.askPsh, 'pshBeta.askPsh');
  assert.equal(beta.commands.restartRuntime, 'pshBeta.restartRuntime');
  assert.notEqual(beta.sidebarViewType, stable.sidebarViewType);
  assert.notEqual(beta.commands.askPsh, stable.commands.askPsh);
});

test('beta extension package name also selects beta ids', () => {
  const beta = pshExtensionIdsForVariant('prod', 'psh-vscode-extension-beta');

  assert.equal(beta.viewContainerId, 'pshBeta');
  assert.equal(beta.sidebarViewType, 'pshBeta.sidebar');
  assert.equal(beta.commands.askPsh, 'pshBeta.askPsh');
});
