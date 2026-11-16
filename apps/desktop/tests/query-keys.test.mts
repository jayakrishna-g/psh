import assert from 'node:assert/strict';
import test from 'node:test';

import { queryKeys } from '../src/renderer/src/lib/query-keys.ts';

test('desktop query key prefixes cover installed skills and MCP config', () => {
  assert.deepEqual(queryKeys.installedSkillsAll(), ['installed-skills']);
  assert.deepEqual(queryKeys.mcpConfigAll(), ['mcp-config']);
  assert.deepEqual(queryKeys.mcpConfigGlobalAll(), ['mcp-config-global']);
});

test('memory query keys isolate personal and workspace scopes', () => {
  assert.deepEqual(queryKeys.globalMemoryFile('http://runtime', 'MEMORY.md'), [
    'global-memory-file',
    'http://runtime',
    'MEMORY.md',
  ]);
  assert.deepEqual(
    queryKeys.workspaceMemoryFile('http://runtime', 'ws-1', 'MEMORY.md'),
    ['workspace-memory-file', 'http://runtime', 'ws-1', 'MEMORY.md'],
  );
});

test('LLM catalog query keys isolate standard and Incognito chats', () => {
  assert.notDeepEqual(
    queryKeys.storeLlms('http://runtime', 'user-1', false),
    queryKeys.storeLlms('http://runtime', 'user-1', true),
  );
});
