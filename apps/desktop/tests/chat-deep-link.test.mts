import assert from 'node:assert/strict';
import test from 'node:test';
import * as chatRoutes from '../src/shared/chat-route.ts';

const link = 'cairnly://workspace/ws_aaaaaaaaaaaa/chat/chat_bbbbbbbbbbbb';

test('chat deep links preserve the workspace and chat identities independently of titles', () => {
  assert.equal(chatRoutes.buildChatDeepLink?.('ws_aaaaaaaaaaaa', 'chat_bbbbbbbbbbbb'), link);
  assert.deepEqual(chatRoutes.parseChatDeepLink?.(link) ?? null, {
    workspaceId: 'ws_aaaaaaaaaaaa', chatId: 'chat_bbbbbbbbbbbb',
  });
});

for (const href of [
  'cairnly://workspace/chat',
  'cairnly://workspace/ws_a/chat/',
  'cairnly://workspace/ws_a/chat/chat_b/extra',
  'cairnly://workspace/ws_a/chat/chat_b?runtimeUrl=https://outside.test',
  'cairnly://workspace/ws_a/chat/chat_b#run',
  'cairnly://user:password@workspace/ws_a/chat/chat_b',
  'cairnly://workspace:123/ws_a/chat/chat_b',
  'cairnly://outside.test/ws_a/chat/chat_b',
  'cairnly://workspace/ws_a/chat/%2Fsettings',
  'cairnly://workspace/ws_a/chat/%252Fsettings',
  'cairnly://workspace/ws_a/chat/..',
  'javascript:alert(1)',
  'https://outside.test/workspace/ws_a/chat/chat_b',
]) {
  test(`chat links reject an invalid or expanded destination: ${href}`, () => {
    assert.equal(chatRoutes.parseChatDeepLink?.(href) ?? null, null);
  });
}

test('old Coordinator chat references remain chat navigation rather than file links', () => {
  assert.deepEqual(chatRoutes.parseChatRoute?.('/workspace/ws_aaaaaaaaaaaa/chat/chat_bbbbbbbbbbbb') ?? null, {
    workspaceId: 'ws_aaaaaaaaaaaa', chatId: 'chat_bbbbbbbbbbbb',
  });
  assert.equal(chatRoutes.parseChatRoute?.('/workspace/report/chat/notes.md') ?? null, null);
});

test('canonical chat hrefs preserve identities and never use the renderer origin', () => {
  assert.equal(chatRoutes.canonicalChatHref?.('/workspace/ws_aaaaaaaaaaaa/chat/chat_bbbbbbbbbbbb'), link);
  assert.equal(chatRoutes.canonicalChatHref?.(link), link);
});

test('canonicalization leaves ordinary files and external websites outside the chat namespace', () => {
  for (const href of ['src/app.ts', '/workspace/report/chat/notes.md', 'https://other.test/workspace/ws_a/chat/chat_b']) {
    assert.equal(chatRoutes.canonicalChatHref?.(href) ?? null, null);
  }
});
