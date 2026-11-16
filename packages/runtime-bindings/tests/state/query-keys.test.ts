import test from 'node:test';
import assert from 'node:assert/strict';

import { runtimeQueryKeys } from '../../src/state/query-keys.js';

test('runtime query keys are stable and scoped by runtime/workspace inputs', () => {
  assert.deepEqual(
    runtimeQueryKeys.workspaceChats('http://127.0.0.1:54321', 'ws_123', 5),
    ['workspaceChats', 'http://127.0.0.1:54321', 'ws_123', 5],
  );
  assert.deepEqual(runtimeQueryKeys.workspaceChatsAll(), ['workspaceChats']);
  assert.deepEqual(
    runtimeQueryKeys.scratchpadProviders('http://127.0.0.1:54321', 'ws_123'),
    ['scratchpad-providers', 'http://127.0.0.1:54321', 'ws_123'],
  );
  assert.deepEqual(
    runtimeQueryKeys.installedSkills('http://127.0.0.1:54321', 'ws_123'),
    ['installed-skills', 'http://127.0.0.1:54321', 'ws_123'],
  );
  assert.deepEqual(runtimeQueryKeys.installedSkillsAll(), ['installed-skills']);
  assert.deepEqual(runtimeQueryKeys.mcpConfigAll(), ['mcp-config']);
  assert.deepEqual(runtimeQueryKeys.mcpConfigGlobalAll(), ['mcp-config-global']);
  assert.deepEqual(
    runtimeQueryKeys.globalMemoryFile('http://127.0.0.1:54321', 'MEMORY.md'),
    ['global-memory-file', 'http://127.0.0.1:54321', 'MEMORY.md'],
  );
  assert.deepEqual(
    runtimeQueryKeys.workspaceMemoryFile(
      'http://127.0.0.1:54321',
      'ws_123',
      'MEMORY.md',
    ),
    ['workspace-memory-file', 'http://127.0.0.1:54321', 'ws_123', 'MEMORY.md'],
  );
  assert.deepEqual(runtimeQueryKeys.catalogCommunitySkillsAll(), ['catalog-community-skills']);
});
