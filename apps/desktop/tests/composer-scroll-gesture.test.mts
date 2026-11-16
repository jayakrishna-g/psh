import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createComposerScrollGesture,
  recordComposerScrollGesture,
  wheelDeltaPx,
} from '../src/renderer/src/features/chat/components/chat-shell/composer-scroll-gesture.ts';

const wheel = (now: number, deltaPx: number, extra: Partial<{ canScroll: boolean; towardShownEnd: boolean }> = {}) => ({
  now,
  deltaPx,
  canScroll: true,
  towardShownEnd: false,
  ...extra,
});

test('a scroll of 24px within one gesture rests the composer, once', () => {
  const gesture = createComposerScrollGesture();
  assert.equal(recordComposerScrollGesture(gesture, wheel(0, 10)), false);
  assert.equal(recordComposerScrollGesture(gesture, wheel(50, 10)), false);
  assert.equal(recordComposerScrollGesture(gesture, wheel(100, 10)), true);
  // The count starts over, so the same gesture does not keep re-resting it.
  assert.equal(recordComposerScrollGesture(gesture, wheel(150, 10)), false);
});

test('small scrolls apart in time are separate gestures', () => {
  const gesture = createComposerScrollGesture();
  assert.equal(recordComposerScrollGesture(gesture, wheel(0, 20)), false);
  assert.equal(recordComposerScrollGesture(gesture, wheel(500, 20)), false);
});

test('a scroll the transcript cannot follow, or toward the end it shows, never rests it', () => {
  const gesture = createComposerScrollGesture();
  assert.equal(recordComposerScrollGesture(gesture, wheel(0, 40, { canScroll: false })), false);
  assert.equal(recordComposerScrollGesture(gesture, wheel(10, 40, { towardShownEnd: true })), false);
});

test('line and page wheels count in pixels', () => {
  assert.equal(wheelDeltaPx({ deltaY: -3, deltaMode: 0 }, 800), 3);
  assert.equal(wheelDeltaPx({ deltaY: 3, deltaMode: 1 }, 800), 48);
  assert.equal(wheelDeltaPx({ deltaY: 1, deltaMode: 2 }, 800), 800);
});
