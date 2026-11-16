import assert from 'node:assert/strict';
import test from 'node:test';

import { acceptChatPlan } from '../../src/runtime-api/api.js';

test('acceptChatPlan sends the selected implementation permission mode', async () => {
  const originalFetch = globalThis.fetch;
  const requestBodies: unknown[] = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requestBodies.push(await request.json());
    return new Response(JSON.stringify({
      next_prompt: 'Start working.',
      harness_mode: 'edit',
      plan_slug: 'plan_a',
    }), { status: 200 });
  }) as typeof fetch;

  try {
    await acceptChatPlan('http://127.0.0.1:7777', 'ws_123', 'chat_123', 'plan_a');
    await acceptChatPlan(
      'http://127.0.0.1:7777',
      'ws_123',
      'chat_123',
      'plan_a',
      'dangerous-edit',
    );
    // Auto goes as the composer sends it: edit, with a reviewer approving.
    await acceptChatPlan('http://127.0.0.1:7777', 'ws_123', 'chat_123', 'plan_a', 'auto', 'codex');

    assert.deepEqual(requestBodies, [
      { plan_slug: 'plan_a', harness_mode: 'edit', auto_mode: false },
      { plan_slug: 'plan_a', harness_mode: 'dangerous-edit', auto_mode: false },
      { plan_slug: 'plan_a', harness_mode: 'edit', auto_mode: true, harness_id: 'codex' },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
