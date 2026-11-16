import test from 'node:test';
import assert from 'node:assert/strict';

import { suggestNextPrompt } from '../../src/runtime-api/api.js';

type SentRequest = { method: string; url: string; body: string };

async function withRuntime(
  body: unknown,
  run: () => Promise<void>,
  status = 200,
): Promise<SentRequest[]> {
  const originalFetch = globalThis.fetch;
  const requests: SentRequest[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push({ method: request.method, url: request.url, body: await request.text() });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
  return requests;
}

test("the next prompt is asked of the chat's runtime route, naming the reply", async () => {
  const [request] = await withRuntime({ message_id: 'a-1', prompt: 'Add a regression test' }, async () => {
    assert.deepEqual(
      await suggestNextPrompt('http://127.0.0.1:7777', 'ws-1', 'chat-1', 'a-1'),
      { message_id: 'a-1', prompt: 'Add a regression test' },
    );
  });
  assert.equal(request?.method, 'POST');
  assert.equal(request?.url, 'http://127.0.0.1:7777/api/workspaces/ws-1/chats/chat-1/prompt-suggestion');
  assert.deepEqual(JSON.parse(request?.body ?? ''), { message_id: 'a-1' });
});

test('no next step reads as a null prompt for the reply asked about', async () => {
  await withRuntime({}, async () => {
    assert.deepEqual(await suggestNextPrompt('http://127.0.0.1:7777', 'ws-1', 'chat-1', 'a-1'), {
      message_id: 'a-1',
      prompt: null,
    });
  });
});

test('a call that failed throws, so the caller can ask again', async () => {
  await withRuntime(
    { detail: 'No suggestion right now' },
    async () => {
      await assert.rejects(suggestNextPrompt('http://127.0.0.1:7777', 'ws-1', 'chat-1', 'a-1'));
    },
    503,
  );
});
