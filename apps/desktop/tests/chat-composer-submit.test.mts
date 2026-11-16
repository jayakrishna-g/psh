import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  NewChatSubmissionSession,
  type NewChatSubmissionPayload,
} from '../src/renderer/src/features/chat/components/new-chat-submission.ts';
import { filterSlashSuggestions } from '../src/renderer/src/features/chat/composer/triggers.ts';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function source(path: string): string {
  return readFileSync(resolve(desktopRoot, path), 'utf8');
}

const submissionPayload = (prompt: string): NewChatSubmissionPayload => ({
  prompt,
  composerPreferences: {
    mode: 'edit',
    llm_id: 'test-model',
    extra_tool_server_ids: [],
    disabled_mcp_server_ids: [],
  },
});

for (const revokedAt of ['before-allocation', 'during-allocation', 'during-prepare']) {
  test(`a Space-owned new-chat submission stops when ownership is revoked ${revokedAt}`, async () => {
    const session = new NewChatSubmissionSession<{ workspaceId: string; runtimeUrl: string }>(() => 'submission');
    const target = { workspaceId: 'created-worktree', runtimeUrl: 'http://original.test' };
    let current = revokedAt !== 'before-allocation';
    const effects: string[] = [];
    const submission = session.start(submissionPayload('Implement this'), {
      targetScope: { workspaceId: 'worktree:source', runtimeUrl: 'http://original.test' },
      targetScopeOf: target => target,
      isCurrent: () => current,
      createChat: async () => {
        effects.push('create');
        await Promise.resolve();
        if (revokedAt === 'during-allocation') current = false;
        return target;
      },
      prepareChat: async () => {
        effects.push('prepare');
        await Promise.resolve();
        if (revokedAt === 'during-prepare') current = false;
      },
      sendPrompt: async () => { effects.push('send'); return true; },
      onSubmissionStarted: () => { effects.push('navigate'); },
    });
    await assert.rejects(submission!, /superseded/);
    assert.deepEqual(effects, revokedAt === 'before-allocation' ? [] : revokedAt === 'during-allocation' ? ['create'] : ['create', 'prepare']);
  });
}

test('leaving a Space after prompt admission does not cancel its in-flight stream', async () => {
  const session = new NewChatSubmissionSession<{ workspaceId: string; runtimeUrl: string }>(() => 'submission');
  const target = { workspaceId: 'created-worktree', runtimeUrl: 'http://original.test' };
  let current = true;
  let accept!: (accepted: boolean) => void;
  const events: string[] = [];
  const submission = session.start(submissionPayload('Implement this'), {
    targetScope: target,
    targetScopeOf: target => target,
    isCurrent: () => current,
    createChat: async () => target,
    sendPrompt: () => { events.push('send'); return new Promise(resolve => { accept = resolve; }); },
    onSubmissionStarted: () => { events.push('navigate'); },
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['send', 'navigate']);
  current = false;
  accept(true);
  assert.deepEqual(await submission, target);
  assert.deepEqual(events, ['send', 'navigate'], 'Acceptance does not trigger new navigation');
});

test('new-chat retry reuses both the created Chat and submission identity after a lost commit acknowledgement', async () => {
  const generatedIds = ['sub_aaaaaaaaaaaaaaaa', 'sub_bbbbbbbbbbbbbbbb'];
  const session = new NewChatSubmissionSession<{ chatId: string }>(() => {
    const next = generatedIds.shift();
    assert.ok(next);
    return next;
  });
  let createCalls = 0;
  const sendCalls: Array<{ chatId: string; submissionId: string }> = [];
  const acknowledgements = [false, true];
  const operations = {
    targetScope: { workspaceId: 'workspace-a', runtimeUrl: 'runtime-a' },
    targetScopeOf: () => ({ workspaceId: 'workspace-a', runtimeUrl: 'runtime-a' }),
    createChat: async () => {
      createCalls += 1;
      return { chatId: 'chat-retained' };
    },
    sendPrompt: async (target: { chatId: string }, submissionId: string) => {
      sendCalls.push({ chatId: target.chatId, submissionId });
      return acknowledgements.shift() ?? false;
    },
  };

  const first = session.start(submissionPayload('same prompt'), operations);
  assert.ok(first);
  await assert.rejects(first, /not durably accepted/);

  const retry = session.start(submissionPayload('same prompt'), operations);
  assert.ok(retry);
  assert.deepEqual(await retry, { chatId: 'chat-retained' });
  assert.equal(createCalls, 1);
  assert.deepEqual(sendCalls, [
    { chatId: 'chat-retained', submissionId: 'sub_aaaaaaaaaaaaaaaa' },
    { chatId: 'chat-retained', submissionId: 'sub_aaaaaaaaaaaaaaaa' },
  ]);
});

test('editing a failed new-chat payload keeps the Chat but allocates a fresh submission identity', async () => {
  const generatedIds = ['sub_aaaaaaaaaaaaaaaa', 'sub_bbbbbbbbbbbbbbbb'];
  const session = new NewChatSubmissionSession<{ chatId: string }>(() => {
    const next = generatedIds.shift();
    assert.ok(next);
    return next;
  });
  let createCalls = 0;
  const submissionIds: string[] = [];
  const acknowledgements = [false, true];
  const operations = {
    targetScope: { workspaceId: 'workspace-a', runtimeUrl: 'runtime-a' },
    targetScopeOf: () => ({ workspaceId: 'workspace-a', runtimeUrl: 'runtime-a' }),
    createChat: async () => {
      createCalls += 1;
      return { chatId: 'chat-retained' };
    },
    sendPrompt: async (_target: { chatId: string }, submissionId: string) => {
      submissionIds.push(submissionId);
      return acknowledgements.shift() ?? false;
    },
  };

  const first = session.start(submissionPayload('first prompt'), operations);
  assert.ok(first);
  await assert.rejects(first, /not durably accepted/);
  const editedRetry = session.start(submissionPayload('edited prompt'), operations);
  assert.ok(editedRetry);
  await editedRetry;

  assert.equal(createCalls, 1);
  assert.deepEqual(submissionIds, [
    'sub_aaaaaaaaaaaaaaaa',
    'sub_bbbbbbbbbbbbbbbb',
  ]);
});

test('new-chat submission admission is synchronous and prevents a second create', async () => {
  let releaseCreate: ((target: { chatId: string }) => void) | undefined;
  let createCalls = 0;
  const session = new NewChatSubmissionSession<{ chatId: string }>(
    () => 'sub_aaaaaaaaaaaaaaaa',
  );
  const operations = {
    targetScope: { workspaceId: 'workspace-a', runtimeUrl: 'runtime-a' },
    targetScopeOf: () => ({ workspaceId: 'workspace-a', runtimeUrl: 'runtime-a' }),
    createChat: () => {
      createCalls += 1;
      return new Promise<{ chatId: string }>((resolveCreate) => {
        releaseCreate = resolveCreate;
      });
    },
    sendPrompt: async () => true,
  };

  const first = session.start(submissionPayload('same prompt'), operations);
  assert.ok(first);
  const duplicate = session.start(submissionPayload('same prompt'), operations);
  assert.equal(duplicate, null);
  assert.equal(createCalls, 1);

  assert.ok(releaseCreate);
  releaseCreate({ chatId: 'chat-retained' });
  await first;
});

test('new-chat exposes its allocated streaming target before durable acceptance', async () => {
  let releaseSend!: (accepted: boolean) => void;
  const sendResult = new Promise<boolean>((resolveSend) => {
    releaseSend = resolveSend;
  });
  const events: string[] = [];
  const session = new NewChatSubmissionSession<{ chatId: string }>(
    () => 'sub_aaaaaaaaaaaaaaaa',
  );
  const submission = session.start(submissionPayload('slow durable commit'), {
    targetScope: { workspaceId: 'workspace-a', runtimeUrl: 'runtime-a' },
    targetScopeOf: () => ({ workspaceId: 'workspace-a', runtimeUrl: 'runtime-a' }),
    createChat: async () => {
      events.push('created');
      return { chatId: 'chat-allocated' };
    },
    prepareChat: async () => {
      events.push('prepared');
    },
    sendPrompt: () => {
      events.push('send-started');
      return sendResult;
    },
    onSubmissionStarted: (target: { chatId: string }) => {
      events.push(`visible:${target.chatId}`);
    },
  });
  assert.ok(submission);

  await new Promise<void>((resolve) => setImmediate(resolve));
  const visibleBeforeCommit = events.includes('visible:chat-allocated');

  releaseSend(true);
  assert.deepEqual(await submission, { chatId: 'chat-allocated' });
  assert.equal(visibleBeforeCommit, true);
  assert.deepEqual(events, [
    'created',
    'prepared',
    'send-started',
    'visible:chat-allocated',
  ]);
});

test('new-chat retry allocates and sends to each newly selected workspace/runtime', async () => {
  const generatedIds = [
    'sub_aaaaaaaaaaaaaaaa',
    'sub_bbbbbbbbbbbbbbbb',
    'sub_cccccccccccccccc',
  ];
  const session = new NewChatSubmissionSession<{
    chatId: string;
    workspaceId: string;
    runtimeUrl: string;
  }>(() => {
    const next = generatedIds.shift();
    assert.ok(next);
    return next;
  });
  const createCalls: string[] = [];
  const sendCalls: Array<{
    chatId: string;
    workspaceId: string;
    runtimeUrl: string;
    submissionId: string;
  }> = [];

  const operationsFor = (
    workspaceId: string,
    runtimeUrl: string,
    accepted: boolean,
  ) => ({
    targetScope: { workspaceId, runtimeUrl },
    targetScopeOf: (target: { workspaceId: string; runtimeUrl: string }) => ({
      workspaceId: target.workspaceId,
      runtimeUrl: target.runtimeUrl,
    }),
    createChat: async () => {
      createCalls.push(`${workspaceId}@${runtimeUrl}`);
      return { chatId: `chat-${workspaceId}`, workspaceId, runtimeUrl };
    },
    sendPrompt: async (
      target: { chatId: string; workspaceId: string; runtimeUrl: string },
      submissionId: string,
    ) => {
      sendCalls.push({ ...target, submissionId });
      return accepted;
    },
  });

  const first = session.start(
    submissionPayload('same prompt'),
    operationsFor('workspace-a', 'runtime-a', false),
  );
  assert.ok(first);
  await assert.rejects(first, /not durably accepted/);

  const runtimeSwitched = session.start(
    submissionPayload('same prompt'),
    operationsFor('workspace-a', 'runtime-b', false),
  );
  assert.ok(runtimeSwitched);
  await assert.rejects(runtimeSwitched, /not durably accepted/);

  const workspaceSwitched = session.start(
    submissionPayload('same prompt'),
    operationsFor('workspace-b', 'runtime-b', true),
  );
  assert.ok(workspaceSwitched);
  assert.deepEqual(await workspaceSwitched, {
    chatId: 'chat-workspace-b',
    workspaceId: 'workspace-b',
    runtimeUrl: 'runtime-b',
  });
  assert.deepEqual(createCalls, [
    'workspace-a@runtime-a',
    'workspace-a@runtime-b',
    'workspace-b@runtime-b',
  ]);
  assert.deepEqual(sendCalls, [
    {
      chatId: 'chat-workspace-a',
      workspaceId: 'workspace-a',
      runtimeUrl: 'runtime-a',
      submissionId: 'sub_aaaaaaaaaaaaaaaa',
    },
    {
      chatId: 'chat-workspace-a',
      workspaceId: 'workspace-a',
      runtimeUrl: 'runtime-b',
      submissionId: 'sub_bbbbbbbbbbbbbbbb',
    },
    {
      chatId: 'chat-workspace-b',
      workspaceId: 'workspace-b',
      runtimeUrl: 'runtime-b',
      submissionId: 'sub_cccccccccccccccc',
    },
  ]);
});

test('new-chat lost-ack retry follows an allocated target when the estimated scope catches up', async () => {
  const generatedIds = ['sub_aaaaaaaaaaaaaaaa', 'sub_bbbbbbbbbbbbbbbb'];
  const session = new NewChatSubmissionSession<{
    chatId: string;
    workspaceId: string;
    runtimeUrl: string;
  }>(() => {
    const next = generatedIds.shift();
    assert.ok(next);
    return next;
  });
  let createCalls = 0;
  const sends: Array<{ chatId: string; submissionId: string }> = [];
  const acknowledgements = [false, true];
  const allocatedTarget = {
    chatId: 'chat-authoritative',
    workspaceId: 'workspace-default',
    runtimeUrl: 'runtime-authoritative',
  };
  const operationsFor = (workspaceId: string | null, runtimeUrl: string | null) => ({
    targetScope: { workspaceId, runtimeUrl },
    targetScopeOf: (target: typeof allocatedTarget) => ({
      workspaceId: target.workspaceId,
      runtimeUrl: target.runtimeUrl,
    }),
    createChat: async () => {
      createCalls += 1;
      return allocatedTarget;
    },
    sendPrompt: async (target: typeof allocatedTarget, submissionId: string) => {
      sends.push({ chatId: target.chatId, submissionId });
      return acknowledgements.shift() ?? false;
    },
  });

  const first = session.start(
    submissionPayload('same prompt'),
    operationsFor(null, 'runtime-estimated'),
  );
  assert.ok(first);
  await assert.rejects(first, /not durably accepted/);

  // Host state now reflects the workspace/runtime returned by allocation.
  const retry = session.start(
    submissionPayload('same prompt'),
    operationsFor('workspace-default', 'runtime-authoritative'),
  );
  assert.ok(retry);
  assert.deepEqual(await retry, allocatedTarget);
  assert.equal(createCalls, 1);
  assert.deepEqual(sends, [
    { chatId: 'chat-authoritative', submissionId: 'sub_aaaaaaaaaaaaaaaa' },
    { chatId: 'chat-authoritative', submissionId: 'sub_aaaaaaaaaaaaaaaa' },
  ]);
});

test('bundled skills are labeled and grouped as composer defaults', () => {
  const english = source('../../packages/localization/renderer/en/chat.json');
  const chinese = source('../../packages/localization/renderer/zh-CN/chat.json');
  const suggestions = filterSlashSuggestions(
    {
      commands: [],
      skills: [
        {
          name: 'find-skills',
          description: 'Discover agent skills',
          scope: 'default',
        },
      ],
    },
    '',
  );

  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0]?.scope, 'default');
  assert.match(english, /"scope_default": "default"/);
  assert.match(chinese, /"scope_default": "默认"/);
});
