import assert from 'node:assert/strict';
import test from 'node:test';
import { formatQuestionCountdown } from '../src/renderer/src/features/chat/components/chat-shell/question-countdown.ts';

test('question countdown uses Runtime deadline across re-renders', () => {
  const deadlineSeconds = 1_700_000_300;
  assert.equal(formatQuestionCountdown(deadlineSeconds, 1_700_000_000_000), '5:00');
  assert.equal(formatQuestionCountdown(deadlineSeconds, 1_700_000_028_000), '4:32');
  assert.equal(formatQuestionCountdown(deadlineSeconds, 1_700_000_299_100), '0:01');
  assert.equal(formatQuestionCountdown(deadlineSeconds, 1_700_000_300_000), '0:00');
});

test('question countdown omits invalid or absent deadlines', () => {
  assert.equal(formatQuestionCountdown(undefined, Date.now()), null);
  assert.equal(formatQuestionCountdown(Number.NaN, Date.now()), null);
});
