import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatStreamManager } from '../../src/streaming-core/stream-manager.js';
import { type ChatEventHandler, type PromptOptions } from '../../src/streaming-core/socket.js';
import type { ScratchRefPart } from '../../src/entrypoints/scratchpad.js';

const REF: ScratchRefPart = {
  type: 'scratch_ref',
  scratchType: 'file',
  refId: 'ref_abcdefgh',
  token: 'scratch:file:ref_abcdefgh',
  providerId: 'local',
  displayName: 'Roadmap.md',
  target: {
    kind: 'local_content',
    contentId: 'content-1',
    mediaType: 'text/markdown',
    sizeBytes: 12,
    sha256: 'a'.repeat(64),
  },
};
test('desktop compatibility stream forwards typed Scratchpad submission fields', async () => {
  const manager = new ChatStreamManager();
  let promptOptions: PromptOptions | undefined;
  let handler: ChatEventHandler | undefined;
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => ({ status: 'joined' }),
    sendPrompt: async (_chatId: string, _prompt: string, options?: PromptOptions) => {
      promptOptions = options;
      return { accepted: true, stream_id: 'stream-1' };
    },
    onChatEvent: (_chatId: string, nextHandler: ChatEventHandler) => {
      handler = nextHandler;
    },
    offChatEvent: () => {},
  };

  const acceptedPromise = manager.submitPrompt(
    'chat-1',
    `Read ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    {
      scratchDraftId: 'draft_abcdefgh',
      scratchRefs: [REF],
    },
  );
  const beforeCommit = await Promise.race([
    acceptedPromise,
    new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending'))),
  ]);
  assert.equal(beforeCommit, 'pending');
  for (let attempt = 0; attempt < 20 && !handler; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(handler);
  handler('prompt_committed', {
    chat_id: 'chat-1',
    stream_id: 'stream-1',
    submission_id: promptOptions?.submission_id,
    user_message_id: 'user-message-1',
  });
  const accepted = await acceptedPromise;

  assert.equal(accepted.accepted, true);
  assert.equal(promptOptions?.scratch_draft_id, 'draft_abcdefgh');
  assert.deepEqual(promptOptions?.scratch_refs, [
    { scratch_type: 'file', ref_id: 'ref_abcdefgh' },
  ]);
  assert.deepEqual(manager.getState('chat-1').messages[0]?.contentParts.at(-1), REF);
  assert.equal(manager.getState('chat-1').messages.length, 2);
});

test('desktop compatibility stream preserves the draft on a pre-commit runtime error', async () => {
  const manager = new ChatStreamManager();
  let handler: ChatEventHandler | undefined;
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => ({ status: 'joined' }),
    sendPrompt: async () => ({ accepted: true, stream_id: 'stream-1' }),
    onChatEvent: (_chatId: string, nextHandler: ChatEventHandler) => {
      handler = nextHandler;
    },
    offChatEvent: () => {},
  };

  const acceptedPromise = manager.submitPrompt(
    'chat-claim-error',
    `Read ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );
  for (let attempt = 0; attempt < 50 && !handler; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(handler);
  handler('error', {
    chat_id: 'chat-claim-error',
    stream_id: 'stream-1',
    error: 'Scratchpad claim rejected',
  });

  assert.equal((await acceptedPromise).accepted, false);
  assert.equal(manager.getState('chat-claim-error').error, 'Scratchpad claim rejected');
  assert.deepEqual(manager.getState('chat-claim-error').messages, []);
});

test('desktop compatibility stream accepts a durable prompt even when model setup fails afterward', async () => {
  const manager = new ChatStreamManager();
  let handler: ChatEventHandler | undefined;
  let submissionId: string | undefined;
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => ({ status: 'joined' }),
    sendPrompt: async (_chatId: string, _prompt: string, options?: PromptOptions) => {
      submissionId = options?.submission_id;
      return { accepted: true, stream_id: 'stream-1', submission_id: submissionId };
    },
    onChatEvent: (_chatId: string, nextHandler: ChatEventHandler) => {
      handler = nextHandler;
    },
    offChatEvent: () => {},
  };

  const acceptedPromise = manager.submitPrompt(
    'chat-model-error',
    `Read ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );
  for (let attempt = 0; attempt < 50 && !handler; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(handler);
  handler('prompt_committed', {
    chat_id: 'chat-model-error',
    stream_id: 'stream-1',
    submission_id: submissionId,
    user_message_id: 'user-message-1',
  });
  handler('error', {
    chat_id: 'chat-model-error',
    stream_id: 'stream-1',
    error: 'Provider authorization failed',
  });

  assert.equal((await acceptedPromise).accepted, true);
  assert.equal(manager.getState('chat-model-error').status, 'error');
  assert.deepEqual(
    manager.getState('chat-model-error').messages[0]?.contentParts.at(-1),
    REF,
  );
});

test('desktop compatibility stream does not cancel a possibly committed turn on timeout', async () => {
  const manager = new ChatStreamManager({ promptCommitTimeoutMs: 5 });
  let cancelled = false;
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => ({ status: 'joined' }),
    sendPrompt: async () => ({ accepted: true, stream_id: 'stream-1' }),
    onChatEvent: () => {},
    offChatEvent: () => {},
    cancel: () => {
      cancelled = true;
    },
  };

  const accepted = await manager.submitPrompt(
    'chat-commit-timeout',
    `Read ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );

  assert.equal(accepted.accepted, false);
  assert.equal(cancelled, false);
  assert.match(manager.getState('chat-commit-timeout').error ?? '', /commit timed out/);
  assert.deepEqual(manager.getState('chat-commit-timeout').messages, []);
});

test('desktop compatibility stream reuses a reconnecting socket when another chat opens', async () => {
  const manager = new ChatStreamManager({ promptCommitTimeoutMs: 1_000 });
  let submissionId: string | undefined;
  let joinCount = 0;
  let reconnected = false;
  let resolveReconnect: (() => void) | undefined;
  (manager as any).runtimeUrl = 'http://runtime.test';
  const socket = {
    connected: true,
    joinChat: async (chatId: string) => {
      joinCount += 1;
      if (chatId !== 'chat-disconnect' || !reconnected) return { status: 'joined' };
      return {
        status: 'joined',
        active_stream_id: 'stream-1',
        snapshot: {
          type: 'stream_snapshot',
          chat_id: 'chat-disconnect',
          stream_id: 'stream-1',
          submission_id: submissionId,
          seq: 2,
          status: 'streaming',
          assistant_content: '',
          assistant_parts: [],
          prompt_committed: true,
          user_message_id: 'user-message-1',
        },
      };
    },
    sendPrompt: async (_chatId: string, _prompt: string, options?: PromptOptions) => {
      submissionId = options?.submission_id;
      return { accepted: true, stream_id: 'stream-1', submission_id: submissionId };
    },
    onChatEvent: () => {},
    offChatEvent: () => {},
    updateAuth: () => {},
    reconnect: () => {},
    waitUntilConnected: () => new Promise<void>((resolve) => {
      resolveReconnect = resolve;
    }),
    syncBackgroundTasks: () => {},
    resumeStream: async () => ({ status: 'no_active_stream' }),
    close: () => {
      throw new Error('A reconnecting same-runtime socket must not be closed');
    },
  };
  (manager as any).socket = socket;

  const acceptedPromise = manager.submitPrompt(
    'chat-disconnect',
    `Read ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );
  for (let attempt = 0; attempt < 50 && !submissionId; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(submissionId);
  socket.connected = false;
  (manager as any).handleSocketDisconnect('transport close');

  const whileDisconnected = await Promise.race([
    acceptedPromise,
    new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending'))),
  ]);
  assert.equal(whileDisconnected, 'pending');

  const openOtherChat = manager.openChat('chat-other');
  const whileReconnecting = await Promise.race([
    openOtherChat.then(() => 'opened' as const),
    new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending'))),
  ]);
  assert.equal(whileReconnecting, 'pending');

  reconnected = true;
  socket.connected = true;
  resolveReconnect?.();
  await openOtherChat;
  await (manager as any).handleReconnect();

  assert.equal((await acceptedPromise).accepted, true);
  assert.equal(manager.getState('chat-disconnect').messages[0]?.content, `Read ${REF.token}`);
  assert.equal(joinCount, 3);
});

test('desktop compatibility retries reuse the stable Scratchpad submission id', async () => {
  const ids: string[] = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const manager = new ChatStreamManager();
    (manager as any).runtimeUrl = 'http://runtime.test';
    (manager as any).socket = {
      connected: true,
      joinChat: async () => ({ status: 'joined' }),
      sendPrompt: async (_chatId: string, _prompt: string, options?: PromptOptions) => {
        ids.push(options?.submission_id ?? '');
        return { accepted: false, error: 'retryable' };
      },
      onChatEvent: () => {},
      offChatEvent: () => {},
    };
    await manager.submitPrompt(
      'chat-stable',
      `Read ${REF.token}`,
      { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
      { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
    );
  }

  assert.match(ids[0] ?? '', /^sub_[a-f0-9]{64}$/);
  assert.equal(ids[1], ids[0]);
});

test('desktop compatibility admits only one concurrent prompt per chat', async () => {
  const manager = new ChatStreamManager();
  let releaseJoin: ((ack: { status: string }) => void) | undefined;
  let joinCount = 0;
  let handlerCount = 0;
  let handler: ChatEventHandler | undefined;
  let submissionId: string | undefined;
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => {
      joinCount += 1;
      return new Promise<{ status: string }>((resolve) => {
        releaseJoin = resolve;
      });
    },
    sendPrompt: async (_chatId: string, _prompt: string, options?: PromptOptions) => {
      submissionId = options?.submission_id;
      return { accepted: true, stream_id: 'stream-1', submission_id: submissionId };
    },
    onChatEvent: (_chatId: string, nextHandler: ChatEventHandler) => {
      handlerCount += 1;
      handler = nextHandler;
    },
    offChatEvent: () => {},
  };

  const first = manager.submitPrompt(
    'chat-concurrent',
    `First ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );
  const second = manager.submitPrompt(
    'chat-concurrent',
    `Second ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );

  assert.equal((await second).accepted, false);
  for (let attempt = 0; attempt < 50 && !releaseJoin; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(releaseJoin);
  releaseJoin({ status: 'joined' });
  for (let attempt = 0; attempt < 50 && !handler; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(handler);
  handler('prompt_committed', {
    chat_id: 'chat-concurrent',
    stream_id: 'stream-1',
    submission_id: submissionId,
    user_message_id: 'user-message-1',
  });

  assert.equal((await first).accepted, true);
  assert.equal(joinCount, 1);
  // Client-core also keeps one ambient background-task handler per joined Chat.
  assert.equal(handlerCount, 2);
  assert.equal(manager.getState('chat-concurrent').messages.length, 2);
  assert.equal(manager.getState('chat-concurrent').messages[0]?.content, `First ${REF.token}`);
});

test('desktop compatibility stream releases a pending submission when its chat closes', async () => {
  const manager = new ChatStreamManager();
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => ({ status: 'joined' }),
    leaveChat: () => {},
    sendPrompt: async () => ({ accepted: true, stream_id: 'stream-1' }),
    onChatEvent: () => {},
    offChatEvent: () => {},
  };

  const acceptedPromise = manager.submitPrompt(
    'chat-close',
    `Read ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  manager.closeChat('chat-close');

  assert.equal((await acceptedPromise).accepted, false);
  assert.match(manager.getState('chat-close').error ?? '', /Chat closed/);
  assert.deepEqual(manager.getState('chat-close').messages, []);
});

test('desktop compatibility stream reports prompt rejection so the composer can retain its draft', async () => {
  const manager = new ChatStreamManager();
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => ({ status: 'joined' }),
    sendPrompt: async () => ({ accepted: false, error: 'Scratchpad claim rejected' }),
    onChatEvent: () => {},
    offChatEvent: () => {},
  };

  const accepted = await manager.submitPrompt(
    'chat-rejected',
    `Read ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );

  assert.equal(accepted.accepted, false);
  assert.equal(manager.getState('chat-rejected').status, 'error');
  assert.equal(manager.getState('chat-rejected').error, 'Scratchpad claim rejected');
  assert.deepEqual(manager.getState('chat-rejected').messages, []);
});

test('desktop compatibility stream reports offline submission so the composer can retain its draft', async () => {
  const manager = new ChatStreamManager();

  const accepted = await manager.submitPrompt(
    'chat-offline',
    `Read ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );

  assert.equal(accepted.accepted, false);
  assert.equal(manager.getState('chat-offline').status, 'error');
  assert.equal(manager.getState('chat-offline').error, 'Runtime URL not set');
});
