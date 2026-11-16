import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverInitialChatSubmission } from '../src/renderer/src/features/chat/composer/initial-chat-submission.ts';

test('staged attachments are submitted without mistaking their tokens for user edits', async () => {
  let sent = '';
  const result = await deliverInitialChatSubmission({
    text: 'Explain this', claim: async () => true, isCurrent: () => true,
    getText: () => 'Explain this @scratch:attachment_1',
    getComparisonText: () => 'Explain this',
    getFingerprint: () => 'document-with-attachment',
    submit: async (text) => { sent = text; return true; }, clear: () => {},
  });
  assert.equal(result, 'submitted');
  assert.equal(sent, 'Explain this @scratch:attachment_1');
});

test('handoff uses the normal composer once and only clears an accepted unchanged draft', async () => {
  let claimed = false, sent = 0, cleared = 0;
  const input = {
    text: 'Hello', claim: async () => { if (claimed) return false; claimed = true; return true; },
    isCurrent: () => true, getText: () => 'Hello', getFingerprint: () => 'document',
    submit: async (text: string) => { assert.equal(text, 'Hello'); sent++; return true; },
    clear: (fingerprint: string) => { assert.equal(fingerprint, 'document'); cleared++; },
  };
  await Promise.all([deliverInitialChatSubmission(input), deliverInitialChatSubmission(input)]);
  assert.equal(sent, 1); assert.equal(cleared, 1);
});

test('failed admission preserves the draft; editing or retargeting never auto-sends', async () => {
  let sent = 0;
  const input = {
    text: 'Hello', claim: async () => true, isCurrent: () => true,
    getText: () => 'Hello', getFingerprint: () => 'document',
    submit: async () => { sent++; return false; }, clear: () => assert.fail('must preserve the draft'),
  };
  await deliverInitialChatSubmission(input);
  assert.equal(sent, 1);
  await deliverInitialChatSubmission({ ...input, getText: () => 'Edited draft' });
  await deliverInitialChatSubmission({ ...input, isCurrent: () => false });
  assert.equal(sent, 1);
});

test('a refreshed editor handle during IPC is not a chat change', async () => {
  let editor = { text: 'Hello', fingerprint: 'same-document' };
  let claimed!: (accepted: boolean) => void;
  const claim = new Promise<boolean>((resolve) => { claimed = resolve; });
  let sent = 0;
  const delivery = deliverInitialChatSubmission({
    text: 'Hello', claim: () => claim, isCurrent: () => true,
    getText: () => editor.text, getFingerprint: () => editor.fingerprint,
    submit: async () => { sent++; return true; }, clear: () => {},
  });
  editor = { ...editor };
  claimed(true);
  assert.equal(await delivery, 'submitted');
  assert.equal(sent, 1);
});

test('removing an attachment while the native claim is pending cancels automatic submission', async () => {
  let fingerprint = 'text-and-attachment';
  let claimed!: (accepted: boolean) => void;
  const claim = new Promise<boolean>((resolve) => { claimed = resolve; });
  const delivery = deliverInitialChatSubmission({
    text: 'Explain this', claim: () => claim, isCurrent: () => true,
    getText: () => 'Explain this', getComparisonText: () => 'Explain this',
    getFingerprint: () => fingerprint,
    submit: async () => assert.fail('must not send a changed attachment selection'),
    clear: () => assert.fail('must preserve the edited draft'),
  });
  fingerprint = 'text-only';
  claimed(true);
  assert.equal(await delivery, 'edited');
});
