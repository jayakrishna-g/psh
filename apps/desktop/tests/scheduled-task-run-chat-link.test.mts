import assert from 'node:assert/strict';
import test from 'node:test';

import { runChatTarget, runChatWorkspaceId } from '../src/renderer/src/features/scheduled-tasks/types.ts';

// A run of a worktree task makes its chat in the task's checkout, which is a
// workspace of its own. Routing to the task's workspace asked for a chat that
// workspace does not hold, and the dock refused the route: "Open this run's
// chat" was dead on every worktree task.

test("a run's chat opens in the workspace the chat is actually in", () => {
  assert.equal(
    runChatWorkspaceId({ chat_workspace_id: 'ws_checkout' }, 'ws_project'),
    'ws_checkout',
  );
});

test('a run whose chat is in the project opens there', () => {
  // History must keep working: a run from before the setting was turned on
  // has its chat in the project, and sending it to the current checkout would
  // break a link that worked.
  assert.equal(
    runChatWorkspaceId({ chat_workspace_id: 'ws_project' }, 'ws_project'),
    'ws_project',
  );
});

test("the task's workspace is the fallback when none was resolved", () => {
  // A runtime that sent no id, a chat that was deleted, or a run with no chat
  // at all. The task's own workspace is where such a chat would be, and it is
  // a valid route, so the button is never built from undefined.
  for (const run of [{ chat_workspace_id: null }, { chat_workspace_id: undefined }, {}]) {
    assert.equal(runChatWorkspaceId(run, 'ws_project'), 'ws_project');
  }
});

test('an empty id is treated as unresolved, not routed to', () => {
  // `''` is not a workspace. Falling back is right; routing to it would build
  // a URL with an empty segment.
  assert.equal(runChatWorkspaceId({ chat_workspace_id: '' }, 'ws_project'), 'ws_project');
});

// Carrying the right id is not enough: the dock only owns a route whose
// workspace is in the Space, and prunes panels for any other. A checkout the
// Runtime made during an unattended run is in no Space, so the link did
// nothing until the folder is adopted as a project.

const task = { workspace_id: 'ws_project', title: 'Nightly digest' };

test('a checkout the Space does not know is adopted before opening', () => {
  const target = runChatTarget(
    { chat_id: 'c1', chat_workspace_id: 'ws_checkout', chat_workspace_root: '/w/checkout' },
    task,
    ['ws_project'],
    true,
  );
  assert.deepEqual(target, {
    workspaceId: 'ws_checkout',
    chatId: 'c1',
    attach: { root: '/w/checkout', label: 'Nightly digest' },
  });
});

test('a workspace the Space already has is opened directly', () => {
  const target = runChatTarget(
    { chat_id: 'c1', chat_workspace_id: 'ws_checkout', chat_workspace_root: '/w/checkout' },
    task,
    ['ws_project', 'ws_checkout'],
    true,
  );
  assert.equal(target?.attach, null);
  assert.equal(target?.workspaceId, 'ws_checkout');
});

test('a chat in the project needs no adoption', () => {
  const target = runChatTarget(
    { chat_id: 'c1', chat_workspace_id: 'ws_project', chat_workspace_root: '/w/project' },
    task,
    ['ws_project'],
    true,
  );
  assert.equal(target?.attach, null);
  assert.equal(target?.workspaceId, 'ws_project');
});

test('no folder means navigate anyway rather than disable the link', () => {
  // What the link did before. Nothing to adopt, and the Space may yet learn
  // the workspace, so this must not become a dead button.
  const target = runChatTarget(
    { chat_id: 'c1', chat_workspace_id: 'ws_checkout', chat_workspace_root: null },
    task,
    ['ws_project'],
    true,
  );
  assert.equal(target?.attach, null);
  assert.equal(target?.workspaceId, 'ws_checkout');
});

test('a run with no chat has nothing to open', () => {
  assert.equal(runChatTarget({ chat_id: null, chat_workspace_id: null, chat_workspace_root: null }, task, [], true), null);
});

test('an SSH Space is not given a project it could not open the chat in', () => {
  // Adopting a local folder returns the Runtime's own workspace id, which is
  // the id the chat is in. A remote one is registered under an id the Desktop
  // mints, so attaching would own the route and still miss the chat.
  const target = runChatTarget(
    { chat_id: 'c1', chat_workspace_id: 'ws_checkout', chat_workspace_root: '/w/checkout' },
    task,
    ['ws_project'],
    false,
  );
  assert.equal(target?.attach, null);
  assert.equal(target?.workspaceId, 'ws_checkout');
});
