import test from 'node:test';
import assert from 'node:assert/strict';

import { WorkspaceChatStore } from '../src/chatStore.js';

test('WorkspaceChatStore persists per-workspace chat ids', async () => {
  const persisted: Record<string, unknown> = {};
  const store = new WorkspaceChatStore({
    get<T>(key: string, defaultValue: T): T {
      return (persisted[key] as T | undefined) ?? defaultValue;
    },
    async update(key: string, value: unknown): Promise<void> {
      persisted[key] = value;
    },
  });

  assert.equal(store.getChatId('workspace-a'), null);
  await store.setChatId('workspace-a', 'chat_123');
  assert.equal(store.getChatId('workspace-a'), 'chat_123');
  await store.clearChatId('workspace-a');
  assert.equal(store.getChatId('workspace-a'), null);
});
