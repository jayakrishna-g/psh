import assert from 'node:assert/strict';
import test from 'node:test';

import { loadChatHydrationRecord } from '../src/renderer/src/lib/chat-hydration.ts';

test('chat hydration overlaps the room join and durable record request', async () => {
  const started: string[] = [];
  let finishOpen!: () => void;
  let finishFetch!: (record: { chatId: string }) => void;
  const open = new Promise<void>((resolve) => { finishOpen = resolve; });
  const record = new Promise<{ chatId: string }>((resolve) => { finishFetch = resolve; });

  const loading = loadChatHydrationRecord(
    () => {
      started.push('open');
      return open;
    },
    () => {
      started.push('fetch');
      return record;
    },
  );

  assert.deepEqual(started, ['open', 'fetch']);
  finishFetch({ chatId: 'chat_remote' });
  finishOpen();
  assert.deepEqual(await loading, { chatId: 'chat_remote' });
});
