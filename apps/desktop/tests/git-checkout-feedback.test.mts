import assert from 'node:assert/strict';
import test from 'node:test';
import { describeCheckoutFailure } from '../src/renderer/src/features/git/lib/checkout-feedback.ts';

const blockedMessage = 'Branch switch stopped because it would overwrite local changes.';

test('checkout blocked by local edits is informational, including the Electron error prefix', () => {
  const error = new Error(`Error invoking remote method 'git-checkout': RuntimeError: error: Your local changes to the following files would be overwritten by checkout:\n\t.cairnly/mcp.json\n\tdesktop-stack/runtime/local_runtime/git/service.py\nPlease commit your changes or stash them before you switch branches.\nAborting`);
  assert.deepEqual(describeCheckoutFailure(error, blockedMessage), {
    tone: 'info', message: blockedMessage,
  });
});

test('checkout blocked by untracked files is informational', () => {
  const error = new Error('error: The following untracked working tree files would be overwritten by checkout:\n\tnew.txt\nPlease move or remove them before you switch branches.\nAborting');
  assert.equal(describeCheckoutFailure(error, blockedMessage).tone, 'info');
});

test('other checkout failures remain errors with their original details', () => {
  const message = 'fatal: unable to access remote repository';
  assert.deepEqual(describeCheckoutFailure(new Error(message), blockedMessage), {
    tone: 'danger', message,
  });
});
