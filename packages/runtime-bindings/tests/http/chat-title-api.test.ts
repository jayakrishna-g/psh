import test from 'node:test';
import assert from 'node:assert/strict';

import { ChatOperations } from '../../src/chat/chat-ops.js';
import { createChat, updateChat } from '../../src/runtime-api/api.js';

const RUNTIME = 'http://127.0.0.1:7777';
const CHAT = { chat_id: 'chat-1', title: 'Plan the release' };

async function captureBodies(run: () => Promise<unknown>): Promise<unknown[]> {
  const originalFetch = globalThis.fetch;
  const bodies: unknown[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    bodies.push(await request.clone().json());
    return new Response(JSON.stringify(CHAT), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
  return bodies;
}

test('a placeholder title is marked so the runtime may name the chat', async () => {
  const [created, resent] = await captureBodies(async () => {
    await createChat(RUNTIME, 'ws-1', {
      title: 'Plan the release',
      titleIsPlaceholder: true,
      composerPreferences: { llm_id: 'model-a' } as never,
    });
    await updateChat(RUNTIME, 'ws-1', 'chat-1', { title: 'Plan the release', titleIsPlaceholder: true });
  });
  assert.equal((created as Record<string, unknown>).title_is_placeholder, true);
  assert.equal((resent as Record<string, unknown>).title_is_placeholder, true);
});

test('a rename and an unmarked title stay final', async () => {
  const [created, renamed] = await captureBodies(async () => {
    await createChat(RUNTIME, 'ws-1', {
      title: 'MR !12: Fix login',
      composerPreferences: { llm_id: 'model-a' } as never,
    });
    await updateChat(RUNTIME, 'ws-1', 'chat-1', { title: 'Release 2.4' });
  });
  assert.equal('title_is_placeholder' in (created as object), false);
  assert.equal('title_is_placeholder' in (renamed as object), false);
});

test("VS Code's prompt-derived title stays a placeholder the runtime can replace", async () => {
  const [body] = await captureBodies(async () => {
    const title = await new ChatOperations().autoNameChat(
      RUNTIME,
      'ws-1',
      'chat-1',
      '  Plan   the release\nfor Friday ',
      80,
    );
    assert.equal(title, 'Plan the release for Friday');
  });
  assert.deepEqual(body, { title: 'Plan the release for Friday', title_is_placeholder: true });
});
