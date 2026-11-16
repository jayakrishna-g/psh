import test from 'node:test';
import assert from 'node:assert/strict';

import {
  shouldShowComposerStatus,
  shouldShowHomeMarketplace,
  shouldStartNewChatFromComposer,
  topbarTitleForView,
} from '../webview-ui/src/appViewModel.js';

test('VS Code topbar title mirrors the requested home/new-chat/chat states', () => {
  assert.equal(
    topbarTitleForView({
      showHistory: true,
      isNewChatMode: false,
      activeChat: { chat_id: 'chat_123', title: 'Workspace title should not leak here' },
    }),
    'Recent chats',
  );

  assert.equal(
    topbarTitleForView({
      showHistory: false,
      isNewChatMode: true,
      activeChat: { chat_id: 'chat_123', title: 'Existing chat' },
    }),
    'New chat',
  );

  assert.equal(
    topbarTitleForView({
      showHistory: false,
      isNewChatMode: false,
      activeChat: { chat_id: 'chat_123', title: 'Investigate login' },
    }),
    'Investigate login',
  );

  assert.equal(
    topbarTitleForView({
      showHistory: false,
      isNewChatMode: false,
      activeChat: { chat_id: 'chat_123', title: null },
    }),
    'chat_123',
  );
});

test('VS Code home and new-chat composers start a fresh chat', () => {
  assert.equal(shouldStartNewChatFromComposer({ showHistory: true, isNewChatMode: false }), true);
  assert.equal(shouldStartNewChatFromComposer({ showHistory: false, isNewChatMode: true }), true);
  assert.equal(shouldStartNewChatFromComposer({ showHistory: false, isNewChatMode: false }), false);
});

test('VS Code home hides chat-adjacent status chrome and shows marketplace', () => {
  assert.equal(shouldShowComposerStatus({ showHistory: true }), false);
  assert.equal(shouldShowComposerStatus({ showHistory: false }), true);
  assert.equal(shouldShowHomeMarketplace({ showHistory: true }), true);
  assert.equal(shouldShowHomeMarketplace({ showHistory: false }), false);
});
