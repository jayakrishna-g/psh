/**
 * With a checkout in hand the agent should read the diff from git, not from
 * the MR Hub MCP — the worktree already has it locally, in full.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildMrActionPrompt } from '../src/renderer/src/features/mr-hub/lib/mr-agent-prompts.js';
import type { MrChatContext } from '../src/renderer/src/features/mr-hub/lib/mr-chat-context.js';

function source(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

const BASE: MrChatContext = {
  projectId: 1516,
  iid: 427,
  title: 'Some MR',
  webUrl: 'https://gitlab.example/x/-/merge_requests/427',
  pathWithNamespace: 'acme/ai_tools',
  sourceBranch: 'feat/thing',
  targetBranch: 'master',
};

const withCheckout: MrChatContext = { ...BASE, checkoutPath: '/root/.cairnly/mr-checkouts/wt/1516-427' };
const withRemoteCheckout: MrChatContext = {
  ...BASE,
  checkoutPath: '/home/u/.cairnly/mr-checkouts/wt/1516-427',
  checkoutHost: { id: 'h1', label: 'remote-gpu-3' },
};

test('with a checkout, the prompt points at git and forbids the changes tool', () => {
  const prompt = buildMrActionPrompt('summarize', withCheckout);

  assert.match(prompt, /Getting the diff — use the checkout, not the MCP/);
  assert.match(prompt, /git diff --stat origin\/master\.\.\.HEAD/);
  assert.match(prompt, /Do NOT call mr_hub__get_merge_request_changes when a checkout exists/);
});

test('the diff range is three-dot against the MR target branch', () => {
  const prompt = buildMrActionPrompt('review', { ...withCheckout, targetBranch: 'release/2.1' });

  // Three dots = only what this MR added since diverging, not target-side drift.
  assert.match(prompt, /git diff --stat origin\/release\/2\.1\.\.\.HEAD/);
  assert.match(prompt, /git fetch origin release\/2\.1/);
  assert.doesNotMatch(prompt, /git diff origin\/release\/2\.1\.\.HEAD[^.]/);
});

test('a remote checkout gets the same git guidance', () => {
  const prompt = buildMrActionPrompt('summarize', withRemoteCheckout);

  assert.match(prompt, /Getting the diff — use the checkout, not the MCP/);
  assert.match(prompt, /git diff --stat origin\/master\.\.\.HEAD/);
});

test('without a checkout the MCP is still the way to read the diff', () => {
  const prompt = buildMrActionPrompt('summarize', BASE);

  assert.match(prompt, /there is no checkout yet/);
  assert.match(prompt, /mr_hub__get_merge_request_changes/);
  assert.doesNotMatch(prompt, /Do NOT call mr_hub__get_merge_request_changes/);
});

test('MR-only facts still come from the MCP even with a checkout', () => {
  const prompt = buildMrActionPrompt('review', withCheckout);

  // git cannot know these, so they must not be swept up in the git guidance.
  assert.match(prompt, /mr_hub__get_merge_request\b/);
  assert.match(prompt, /mr_hub__get_merge_request_discussions/);
  assert.match(prompt, /comment posting/);
});

test('every action that reads the diff defers to the shared block', () => {
  for (const action of ['summarize', 'summarize-overall', 'summarize-files', 'review'] as const) {
    const prompt = buildMrActionPrompt(action, withCheckout);
    assert.match(
      prompt,
      /Getting the diff/,
      `${action} lost the diff-source guidance`,
    );
  }
});
