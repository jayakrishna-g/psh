import test from 'node:test';
import assert from 'node:assert/strict';

import { zodExtensionIdsForVariant } from '../src/extensionIds.js';

test('stable extension ids preserve the existing VS Code command and view names', () => {
  const ids = zodExtensionIdsForVariant('prod');

  assert.equal(ids.viewContainerId, 'zod');
  assert.equal(ids.sidebarViewType, 'zod.sidebar');
  assert.equal(ids.runtimePanelViewType, 'zod.runtimeView');
  assert.equal(ids.mcpAppPanelViewType, 'zod.mcpApp');
  assert.equal(ids.commands.askZod, 'zod.askZod');
  assert.equal(ids.commands.restartRuntime, 'zod.restartRuntime');
});

test('beta extension ids are side-by-side with stable ids', () => {
  const stable = zodExtensionIdsForVariant('prod');
  const beta = zodExtensionIdsForVariant('beta');

  assert.equal(beta.viewContainerId, 'zodBeta');
  assert.equal(beta.sidebarViewType, 'zodBeta.sidebar');
  assert.equal(beta.runtimePanelViewType, 'zodBeta.runtimeView');
  assert.equal(beta.mcpAppPanelViewType, 'zodBeta.mcpApp');
  assert.equal(beta.commands.askZod, 'zodBeta.askZod');
  assert.equal(beta.commands.restartRuntime, 'zodBeta.restartRuntime');
  assert.notEqual(beta.sidebarViewType, stable.sidebarViewType);
  assert.notEqual(beta.commands.askZod, stable.commands.askZod);
});

test('beta extension package name also selects beta ids', () => {
  const beta = zodExtensionIdsForVariant('prod', 'zod-vscode-extension-beta');

  assert.equal(beta.viewContainerId, 'zodBeta');
  assert.equal(beta.sidebarViewType, 'zodBeta.sidebar');
  assert.equal(beta.commands.askZod, 'zodBeta.askZod');
});
