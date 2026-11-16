import assert from 'node:assert/strict';
import test from 'node:test';

import {
  feedbackSchema,
  NEGATIVE_REASONS,
  POSITIVE_REASONS,
} from '../src/renderer/src/features/chat/components/message-bubble/feedback-schema.ts';

// ─── Schema validation tests ───────────────────────────────────────────────

test('feedback schema accepts valid positive feedback with a single reason', () => {
  const result = feedbackSchema.safeParse({
    rating: 'positive',
    reasons: ['solved_my_task'],
  });
  assert.ok(result.success);
  if (result.success) {
    assert.equal(result.data.rating, 'positive');
    assert.deepEqual(result.data.reasons, ['solved_my_task']);
    assert.equal(result.data.details, undefined);
  }
});

test('feedback schema accepts valid positive feedback with multiple reasons and details', () => {
  const result = feedbackSchema.safeParse({
    rating: 'positive',
    reasons: ['solved_my_task', 'fast_and_efficient'],
    details: '  Great response!  ',
  });
  assert.ok(result.success);
  if (result.success) {
    assert.equal(result.data.rating, 'positive');
    assert.deepEqual(result.data.reasons, ['solved_my_task', 'fast_and_efficient']);
    assert.equal(result.data.details, 'Great response!');
  }
});

test('feedback schema accepts valid negative feedback with multiple reasons', () => {
  const result = feedbackSchema.safeParse({
    rating: 'negative',
    reasons: ['incorrect_or_incomplete', 'slow_or_buggy'],
  });
  assert.ok(result.success);
  if (result.success) {
    assert.equal(result.data.rating, 'negative');
    assert.deepEqual(result.data.reasons, ['incorrect_or_incomplete', 'slow_or_buggy']);
  }
});

test('feedback schema rejects empty reasons array', () => {
  const result = feedbackSchema.safeParse({
    rating: 'positive',
    reasons: [],
  });
  assert.ok(!result.success);
  if (!result.success) {
    const errors = result.error.flatten().fieldErrors;
    assert.ok(errors.reasons?.length);
    assert.match(errors.reasons![0], /at least one reason/i);
  }
});

test('feedback schema rejects mismatched reason (positive rating with negative reason)', () => {
  const result = feedbackSchema.safeParse({
    rating: 'positive',
    reasons: ['incorrect_or_incomplete'],
  });
  assert.ok(!result.success);
  if (!result.success) {
    const errors = result.error.flatten().fieldErrors;
    assert.ok(errors.reasons?.length);
    assert.match(errors.reasons![0], /Invalid enum value/);
  }
});

test('feedback schema rejects mismatched reason (negative rating with positive reason)', () => {
  const result = feedbackSchema.safeParse({
    rating: 'negative',
    reasons: ['solved_my_task'],
  });
  assert.ok(!result.success);
  if (!result.success) {
    const errors = result.error.flatten().fieldErrors;
    assert.ok(errors.reasons?.length);
  }
});

test('feedback schema rejects details exceeding 2000 characters', () => {
  const result = feedbackSchema.safeParse({
    rating: 'negative',
    reasons: ['other'],
    details: 'x'.repeat(2001),
  });
  assert.ok(!result.success);
  if (!result.success) {
    const errors = result.error.flatten().fieldErrors;
    assert.ok(errors.details?.length);
    assert.match(errors.details![0], /2000 characters/);
  }
});

test('feedback schema accepts details at exactly 2000 characters', () => {
  const result = feedbackSchema.safeParse({
    rating: 'negative',
    reasons: ['other'],
    details: 'x'.repeat(2000),
  });
  assert.ok(result.success);
});

test('feedback schema trims whitespace from details', () => {
  const result = feedbackSchema.safeParse({
    rating: 'negative',
    reasons: ['other'],
    details: '   hello world   ',
  });
  assert.ok(result.success);
  if (result.success) {
    assert.equal(result.data.details, 'hello world');
  }
});

test('feedback schema treats empty string details as undefined', () => {
  const result = feedbackSchema.safeParse({
    rating: 'negative',
    reasons: ['other'],
    details: '',
  });
  assert.ok(result.success);
  if (result.success) {
    assert.equal(result.data.details, undefined);
  }
});

test('feedback schema rejects unknown rating values', () => {
  const result = feedbackSchema.safeParse({
    rating: 'neutral',
    reasons: ['other'],
  });
  assert.ok(!result.success);
});

test('feedback schema rejects unknown reason values', () => {
  const result = feedbackSchema.safeParse({
    rating: 'negative',
    reasons: ['nonexistent_reason'],
  });
  assert.ok(!result.success);
});

// ─── Reason constant tests ─────────────────────────────────────────────────

test('POSITIVE_REASONS contains the expected chip values', () => {
  assert.deepEqual(POSITIVE_REASONS, [
    'solved_my_task',
    'followed_my_instructions',
    'good_code_quality',
    'fast_and_efficient',
    'useful_autonomy',
    'other',
  ]);
});

test('NEGATIVE_REASONS contains the expected chip values', () => {
  assert.deepEqual(NEGATIVE_REASONS, [
    'incorrect_or_incomplete',
    'did_not_follow_instructions',
    'off_track_wrong_scope',
    'lost_context',
    'slow_or_buggy',
    'safety_or_legal_concern',
    'inappropriate_tone',
    'not_satisfied_with_answer',
    'error',
    'other',
  ]);
});

test('POSITIVE_REASONS and NEGATIVE_REASONS only share "other"', () => {
  const positiveSet = new Set(POSITIVE_REASONS);
  const negativeSet = new Set(NEGATIVE_REASONS);
  const overlap = [...positiveSet].filter((r) => negativeSet.has(r));
  assert.deepEqual(overlap, ['other']);
});
