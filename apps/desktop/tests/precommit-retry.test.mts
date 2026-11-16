import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatStreamManager, type ChatStreamState } from '../../../packages/runtime-bindings/src/streaming-core/stream-manager.ts';
import type { ChatEventHandler } from '../../../packages/runtime-bindings/src/streaming-core/socket.ts';
import type { ChatRecord, ComposerPreferences, PromptAck, StreamSnapshotPayload } from '../../../packages/runtime-bindings/src/core/types.ts';
import { regenerableUserMessageId } from '../src/renderer/src/features/chat/lib/task-wakeup.ts';
import { latestTurnError, turnOutcome } from '../src/renderer/src/features/chat/components/message-bubble/assistant-message-layout.ts';

const chatId = 'precommit-retry';
const preferences: ComposerPreferences = { mode: 'edit', llm_id: 'fixture', extra_tool_server_ids: [] };
const failure = 'New assignment could not load its model';
const record: ChatRecord = {
  chat_id: chatId, title: 'Worker', status: 'active', is_pinned: false,
  metadata: {}, extra: {}, composer_preferences: preferences,
  local_tools: [], tool_count: 0, warnings: [],
  messages: [
    { chat_id: chatId, message_id: 'prompt-a', role: 'user', content: 'Assignment A', metadata: {}, variant_count: 1 },
    { chat_id: chatId, message_id: 'answer-a', role: 'assistant', content: 'A complete', metadata: {}, variant_count: 1 },
  ],
};
const failedSnapshot: StreamSnapshotPayload = {
  type: 'stream_snapshot', chat_id: chatId, stream_id: 'stream-b', submission_id: 'sub_b',
  seq: 1, status: 'error', prompt_committed: false, user_message_id: null,
  assistant_content: '', assistant_parts: [], error: failure, error_code: 'model_config_error',
};
const admittingSnapshot: StreamSnapshotPayload = {
  ...failedSnapshot, seq: 0, status: 'streaming', error: null, error_code: null,
};

function attachTransport(manager: ChatStreamManager) {
  const handlers = new Set<ChatEventHandler>();
  const sendPrompt: (chatId: string, prompt: string, options?: { submission_id?: string }) => Promise<PromptAck> = async () => {
    throw new Error('Opening a failed admission must not send a prompt');
  };
  const socket = {
    connected: true,
    joinChat: async () => ({ status: 'joined', active_stream_id: null as string | null, snapshot: null as StreamSnapshotPayload | null }),
    resumeStream: async () => ({ status: 'completed', snapshot: failedSnapshot }),
    sendPrompt,
    onChatEvent: (_chatId: string, handler: ChatEventHandler) => { handlers.add(handler); },
    offChatEvent: (_chatId: string, handler: ChatEventHandler) => { handlers.delete(handler); },
    leaveChat: () => {},
    syncBackgroundTasks: () => {},
  };
  // Replace only the external transport; history, snapshots and Retry use production code.
  Object.assign(manager, { runtimeUrl: 'http://runtime.test', socket });
  return {
    socket,
    emit: (event: string, data: Record<string, unknown>) => {
      for (const handler of [...handlers]) handler(event, data);
    },
  };
}

function failedTurnRetryParents(state: ChatStreamState): Array<string | null> {
  return state.messages.flatMap((message, index) => (
    message.role === 'assistant' && turnOutcome(message.finishReason, message.error) === 'failed'
      // ChatShell's Retry handler resolves the parent from this exact slice.
      ? [regenerableUserMessageId(state.messages.slice(0, index + 1))]
      : []
  ));
}

function assertAdmissionFailure(manager: ChatStreamManager) {
  const state = manager.getState(chatId);
  assert.deepEqual(failedTurnRetryParents(state), [], 'B must not expose a Retry that regenerates completed A');
  assert.deepEqual(state.messages.map(message => message.messageId), ['prompt-a', 'answer-a']);
  assert.equal(state.status, 'error');
  assert.equal(state.error, failure, 'the admission error remains available to the chat banner');
  assert.equal(latestTurnError(state.messages), null, 'the error must not be attributed to A');
  assert.equal(state.llmRetryStatus, null);
  assert.equal(state.activeStreamId, null);
  assert.equal(state.streamingMessageId, null);
}

test('a live uncommitted B failure after completed A cannot retry A, including after rejoin', async () => {
  const manager = new ChatStreamManager();
  const { socket, emit } = attachTransport(manager);
  manager.hydrateFromRecord(chatId, record);
  socket.sendPrompt = async (_chatId, _prompt, options) => {
    queueMicrotask(() => emit('error', {
      chat_id: chatId, stream_id: 'stream-b', submission_id: options?.submission_id,
      error: failure, error_code: 'model_config_error',
    }));
    return { accepted: true, stream_id: 'stream-b', submission_id: options?.submission_id };
  };

  assert.equal(await manager.send(chatId, 'Assignment B', preferences), false, 'keep the unsaved B draft');
  assertAdmissionFailure(manager);
  assert.deepEqual(manager.getState(chatId).errorInfo, { code: 'model_config_error', detail: null });

  socket.joinChat = async () => ({ status: 'joined', active_stream_id: null, snapshot: failedSnapshot });
  manager.closeChat(chatId);
  await manager.openChat(chatId);
  assertAdmissionFailure(manager);
});

test('a reopened uncommitted B snapshot cannot create a failed turn that retries A', async (t) => {
  for (const order of ['record-first', 'join-first'] as const) {
    await t.test(order, async () => {
      const manager = new ChatStreamManager();
      const { socket } = attachTransport(manager);
      socket.joinChat = async () => ({ status: 'joined', active_stream_id: null, snapshot: failedSnapshot });
      if (order === 'record-first') manager.hydrateFromRecord(chatId, record);
      await manager.openChat(chatId);
      if (order === 'join-first') manager.hydrateFromRecord(chatId, record);

      assertAdmissionFailure(manager);
      assert.deepEqual(manager.getState(chatId).errorInfo, { code: 'model_config_error', detail: null });
    });
  }
});

test('joining uncommitted B then observing its failure never exposes Retry for A', async (t) => {
  for (const ending of ['live-error', 'terminal-snapshot'] as const) {
    for (const order of ['record-first', 'join-first'] as const) {
      await t.test(`${ending}, ${order}`, async () => {
        const manager = new ChatStreamManager();
        const { socket, emit } = attachTransport(manager);
        socket.joinChat = async () => ({ status: 'joined', active_stream_id: 'stream-b', snapshot: admittingSnapshot });
        socket.resumeStream = async () => ({ status: 'snapshot', snapshot: admittingSnapshot });
        if (order === 'record-first') manager.hydrateFromRecord(chatId, record);
        await manager.openChat(chatId);
        if (order === 'join-first') manager.hydrateFromRecord(chatId, record);
        assert.equal(manager.getState(chatId).activeStreamId, 'stream-b');

        // Neither a different stream nor a different submission can commit B.
        emit('prompt_committed', { chat_id: chatId, stream_id: 'stream-old', submission_id: 'sub_b', user_message_id: 'prompt-old' });
        emit('prompt_committed', { chat_id: chatId, stream_id: 'stream-b', submission_id: 'sub_other', user_message_id: 'prompt-other' });
        if (ending === 'live-error') {
          emit('error', { chat_id: chatId, stream_id: 'stream-b', submission_id: 'sub_b', seq: 1,
            error: failure, error_code: 'model_config_error' });
        } else {
          socket.resumeStream = async () => ({ status: 'completed', snapshot: failedSnapshot });
          await manager.resumeStream(chatId);
        }

        assertAdmissionFailure(manager);
        assert.deepEqual(manager.getState(chatId).errorInfo, { code: 'model_config_error', detail: null });
        manager.hydrateFromRecord(chatId, record);
        assertAdmissionFailure(manager);
      });
    }
  }
});

test('a fresh precommit join recognizes B commitment without a local submission', async () => {
  const manager = new ChatStreamManager();
  const { socket, emit } = attachTransport(manager);
  manager.hydrateFromRecord(chatId, record);
  socket.joinChat = async () => ({ status: 'joined', active_stream_id: 'stream-b', snapshot: admittingSnapshot });
  socket.resumeStream = async () => ({ status: 'snapshot', snapshot: admittingSnapshot });
  await manager.openChat(chatId);

  emit('prompt_committed', { chat_id: chatId, stream_id: 'stream-b', submission_id: 'sub_b', user_message_id: 'prompt-b' });
  manager.hydrateFromRecord(chatId, { ...record, messages: [...record.messages, {
    chat_id: chatId, message_id: 'prompt-b', role: 'user', content: 'Assignment B', metadata: {}, variant_count: 1,
  }] });
  emit('text_delta', { chat_id: chatId, stream_id: 'stream-b', text: 'B progress' });
  emit('error', { chat_id: chatId, stream_id: 'stream-b', error: failure });

  const state = manager.getState(chatId);
  assert.deepEqual(failedTurnRetryParents(state), ['prompt-b']);
  assert.equal(state.messages.at(-2)?.content, 'B progress');
  assert.equal(latestTurnError(state.messages), failure);
});

test('a joined committed B failure cannot retry A while B history is still loading', async (t) => {
  for (const commitment of ['live-commit', 'active-snapshot', 'terminal-snapshot'] as const) {
    await t.test(commitment, async () => {
      const manager = new ChatStreamManager();
      const { socket, emit } = attachTransport(manager);
      manager.hydrateFromRecord(chatId, record);
      const snapshot = commitment === 'live-commit' ? admittingSnapshot : {
        ...(commitment === 'terminal-snapshot' ? failedSnapshot : admittingSnapshot),
        prompt_committed: true, user_message_id: 'prompt-b',
      };
      socket.joinChat = async () => ({ status: 'joined', active_stream_id: 'stream-b', snapshot });
      socket.resumeStream = async () => ({ status: commitment === 'terminal-snapshot' ? 'completed' : 'snapshot', snapshot });
      await manager.openChat(chatId);
      if (commitment === 'live-commit') {
        emit('prompt_committed', { chat_id: chatId, stream_id: 'stream-b', submission_id: 'sub_b', user_message_id: 'prompt-b' });
      }
      if (commitment !== 'terminal-snapshot') {
        emit('error', { chat_id: chatId, stream_id: 'stream-b', submission_id: 'sub_b', error: failure });
      }

      const state = manager.getState(chatId);
      assert.deepEqual(failedTurnRetryParents(state), [null], 'do not substitute A for the committed B prompt that has not loaded');
      assert.equal(state.error, failure);
      assert.equal(latestTurnError(state.messages), failure, 'keep the committed turn failure visible');

      manager.hydrateFromRecord(chatId, { ...record, messages: [...record.messages, {
        chat_id: chatId, message_id: 'prompt-b', role: 'user', content: 'Assignment B', metadata: {}, variant_count: 1,
      }, {
        chat_id: chatId, message_id: 'answer-b', role: 'assistant', content: '', metadata: {}, variant_count: 1,
        finish_reason: 'error', error: failure,
      }] });
      assert.deepEqual(failedTurnRetryParents(manager.getState(chatId)), ['prompt-b']);
    });
  }
});

test('a delayed precommit snapshot cannot undo a live B commitment', async (t) => {
  for (const origin of ['fresh-join', 'local-send'] as const) {
    await t.test(origin, async () => {
      const manager = new ChatStreamManager();
      const { socket, emit } = attachTransport(manager);
      manager.hydrateFromRecord(chatId, record);
      let submissionId = 'sub_b';
      if (origin === 'fresh-join') {
        socket.joinChat = async () => ({ status: 'joined', active_stream_id: 'stream-b', snapshot: admittingSnapshot });
        socket.resumeStream = async () => ({ status: 'snapshot', snapshot: admittingSnapshot });
        await manager.openChat(chatId);
      } else {
        socket.sendPrompt = async (_chatId, _prompt, options) => {
          submissionId = options!.submission_id!;
          return { accepted: true, stream_id: 'stream-b', submission_id: submissionId };
        };
      }
      let finishSend: Promise<unknown> | undefined;
      if (origin === 'local-send') {
        let admitted!: () => void;
        const admission = new Promise<void>(resolve => { admitted = resolve; });
        finishSend = manager.submitPrompt(chatId, 'Assignment B', preferences, { onAdmitted: admitted });
        await admission;
      }
      let release!: (ack: { status: string; snapshot: StreamSnapshotPayload }) => void;
      socket.resumeStream = () => new Promise(resolve => { release = resolve; });
      const resuming = manager.resumeStream(chatId);
      emit('prompt_committed', { chat_id: chatId, stream_id: 'stream-b', submission_id: submissionId, seq: 1, user_message_id: 'prompt-b' });
      if (origin === 'fresh-join') {
        manager.hydrateFromRecord(chatId, { ...record, messages: [...record.messages, {
          chat_id: chatId, message_id: 'prompt-b', role: 'user', content: 'Assignment B', metadata: {}, variant_count: 1,
        }] });
      }
      release({ status: 'snapshot', snapshot: { ...admittingSnapshot, submission_id: submissionId } });
      await resuming;
      if (finishSend) assert.deepEqual(await finishSend, { accepted: true, disposition: 'started' });
      emit('error', { chat_id: chatId, stream_id: 'stream-b', submission_id: submissionId, seq: 2, error: failure });

      assert.deepEqual(failedTurnRetryParents(manager.getState(chatId)), ['prompt-b']);
      assert.equal(latestTurnError(manager.getState(chatId).messages), failure);
    });
  }
});

test('a fresh join retains commitment and failure received while resume is pending', async (t) => {
  for (const failureOrder of ['before-resume-ack', 'after-resume-ack'] as const) {
    await t.test(failureOrder, async () => {
      const manager = new ChatStreamManager();
      const { socket, emit } = attachTransport(manager);
      manager.hydrateFromRecord(chatId, record);
      socket.joinChat = async () => ({ status: 'joined', active_stream_id: 'stream-b', snapshot: admittingSnapshot });
      let entered!: () => void;
      const resuming = new Promise<void>(resolve => { entered = resolve; });
      let release!: (ack: { status: string; snapshot: StreamSnapshotPayload }) => void;
      socket.resumeStream = () => new Promise(resolve => { release = resolve; entered(); });
      const opening = manager.openChat(chatId);
      await resuming;
      emit('prompt_committed', { chat_id: chatId, stream_id: 'stream-b', submission_id: 'sub_b', seq: 1, user_message_id: 'prompt-b' });
      const fail = () => emit('error', { chat_id: chatId, stream_id: 'stream-b', submission_id: 'sub_b', seq: 2, error: failure });
      if (failureOrder === 'before-resume-ack') fail();
      release({ status: 'snapshot', snapshot: admittingSnapshot });
      await opening;
      if (failureOrder === 'after-resume-ack') fail();

      assert.equal(manager.getState(chatId).status, 'error');
      assert.equal(latestTurnError(manager.getState(chatId).messages), failure);
      assert.deepEqual(failedTurnRetryParents(manager.getState(chatId)), [null], 'B stays failed without borrowing A as its Retry parent');
    });
  }
});

test('a joined continuation keeps the original prompt as its Retry parent', async (t) => {
  for (const path of ['snapshot', 'repeat-snapshot', 'live-commit'] as const) {
    await t.test(path, async () => {
      const manager = new ChatStreamManager();
      const { socket, emit } = attachTransport(manager);
      const continuedRecord: ChatRecord = { ...record, messages: [record.messages[0], {
        ...record.messages[1], finish_reason: 'user_stopped', continued_by: 'hidden-continue',
      }] };
      manager.hydrateFromRecord(chatId, path === 'live-commit' ? record : continuedRecord);
      const snapshot = path === 'live-commit' ? admittingSnapshot : {
        ...admittingSnapshot, prompt_committed: true, user_message_id: 'hidden-continue', assistant_content: 'A continued',
      };
      socket.joinChat = async () => ({ status: 'joined', active_stream_id: 'stream-b', snapshot });
      socket.resumeStream = async () => ({ status: 'snapshot', snapshot });
      await manager.openChat(chatId);
      if (path === 'repeat-snapshot') await manager.resumeStream(chatId);
      if (path === 'live-commit') {
        emit('prompt_committed', { chat_id: chatId, stream_id: 'stream-b', submission_id: 'sub_b', user_message_id: 'hidden-continue' });
        manager.hydrateFromRecord(chatId, continuedRecord);
      }
      emit('error', { chat_id: chatId, stream_id: 'stream-b', submission_id: 'sub_b', error: failure });

      assert.deepEqual(failedTurnRetryParents(manager.getState(chatId)), ['prompt-a']);
      assert.equal(latestTurnError(manager.getState(chatId).messages), failure);
    });
  }
});

test('a resumed uncommitted local send rolls back immediately with its admission error', async (t) => {
  for (const ending of ['live-error', 'terminal-snapshot', 'legacy-terminal-snapshot'] as const) {
    await t.test(ending, async () => {
      const errors: string[] = [];
      const manager = new ChatStreamManager({ promptCommitTimeoutMs: 500, onStreamError: (_id, error) => errors.push(error) });
      const { socket, emit } = attachTransport(manager);
      manager.hydrateFromRecord(chatId, record);
      let submissionId: string | undefined;
      socket.sendPrompt = async (_chatId, _prompt, options) => {
        submissionId = options?.submission_id;
        return { accepted: true, stream_id: 'stream-b', submission_id: submissionId };
      };
      let admitted!: () => void;
      const admission = new Promise<void>(resolve => { admitted = resolve; });
      const send = manager.submitPrompt(chatId, 'Assignment B', preferences, { onAdmitted: admitted });
      await admission;
      socket.resumeStream = async () => ({ status: 'snapshot', snapshot: { ...admittingSnapshot, submission_id: submissionId } });
      await manager.resumeStream(chatId);
      if (ending === 'live-error') {
        emit('error', { chat_id: chatId, stream_id: 'stream-b', submission_id: submissionId, seq: 1,
          error: failure, error_code: 'model_config_error' });
      } else {
        socket.resumeStream = async () => ({ status: 'completed', snapshot: {
          ...failedSnapshot, submission_id: submissionId,
          prompt_committed: ending === 'legacy-terminal-snapshot' ? undefined : false,
        } });
        await manager.resumeStream(chatId);
      }

      assert.deepEqual(await send, { accepted: false, error: failure });
      assertAdmissionFailure(manager);
      assert.deepEqual(manager.getState(chatId).errorInfo, { code: 'model_config_error', detail: null });
      assert.deepEqual(errors, [failure], 'notify the admission failure exactly once');
    });
  }
});

test('a queued committed turn following a precommit join keeps its own Retry parent', async () => {
  const manager = new ChatStreamManager();
  const { socket, emit } = attachTransport(manager);
  manager.hydrateFromRecord(chatId, record);
  socket.joinChat = async () => ({ status: 'joined', active_stream_id: 'stream-b', snapshot: admittingSnapshot });
  socket.resumeStream = async () => ({ status: 'snapshot', snapshot: admittingSnapshot });
  await manager.openChat(chatId);
  emit('prompt_started', {
    chat_id: chatId, stream_id: 'stream-c', submission_id: 'sub_c', queue_item: {
      chat_id: chatId, queue_id: 'queue-c', submission_id: 'sub_c', user_message_id: 'prompt-c',
      prompt: 'Assignment C', mode: 'append', extra_tool_server_ids: [], image_urls: [], position: 0,
      created_at: '2026-10-22T00:00:00Z',
    },
  });
  emit('error', { chat_id: chatId, stream_id: 'stream-c', submission_id: 'sub_c', error: 'C failed' });

  assert.deepEqual(failedTurnRetryParents(manager.getState(chatId)), ['prompt-c']);
  assert.equal(latestTurnError(manager.getState(chatId).messages), 'C failed');
});

test('a committed B failure still retries B after completed A', async (t) => {
  for (const path of ['live', 'snapshot'] as const) {
    await t.test(path, async () => {
      const manager = new ChatStreamManager();
      const { socket, emit } = attachTransport(manager);
      manager.hydrateFromRecord(chatId, record);
      if (path === 'live') {
        socket.sendPrompt = async (_chatId, _prompt, options) => {
          queueMicrotask(() => {
            emit('prompt_committed', {
              chat_id: chatId, stream_id: 'stream-b', submission_id: options?.submission_id,
              user_message_id: 'prompt-b',
            });
            emit('error', { chat_id: chatId, stream_id: 'stream-b', error: failure });
          });
          return { accepted: true, stream_id: 'stream-b', submission_id: options?.submission_id };
        };
        assert.equal(await manager.send(chatId, 'Assignment B', preferences), true);
      } else {
        manager.hydrateFromRecord(chatId, {
          ...record,
          messages: [...record.messages, {
            chat_id: chatId, message_id: 'prompt-b', role: 'user', content: 'Assignment B', metadata: {}, variant_count: 1,
          }],
        });
        socket.joinChat = async () => ({ status: 'joined', active_stream_id: 'stream-b', snapshot: null });
        socket.resumeStream = async () => ({
          status: 'completed', snapshot: { ...failedSnapshot, prompt_committed: true, user_message_id: 'prompt-b' },
        });
        await manager.openChat(chatId);
      }

      const state = manager.getState(chatId);
      assert.deepEqual(failedTurnRetryParents(state), ['prompt-b']);
      assert.equal(state.messages.find(message => message.messageId === 'prompt-b')?.content, 'Assignment B');
      assert.equal(latestTurnError(state.messages), failure);
      assert.equal(state.error, failure);
    });
  }
});
