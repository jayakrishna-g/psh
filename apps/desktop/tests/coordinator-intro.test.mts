import assert from 'node:assert/strict';
import test from 'node:test';
import { shouldOpenCoordinatorIntro } from '../src/renderer/src/features/manager/coordinator-intro-policy.ts';

test('Space Assistant introduces itself on the first visit and on an empty conversation', () => {
  assert.equal(shouldOpenCoordinatorIntro({ ready: true, seen: false, empty: false }), true, 'first visit');
  assert.equal(shouldOpenCoordinatorIntro({ ready: true, seen: true, empty: true }), true, 'empty conversation');
  assert.equal(shouldOpenCoordinatorIntro({ ready: true, seen: true, empty: false }), false, 'a used conversation stays quiet');
});

test('the intro waits for the conversation and for the seen state before opening on a first visit', () => {
  assert.equal(shouldOpenCoordinatorIntro({ ready: false, seen: false, empty: true }), false,
    'never while Coordinator cannot open, so it is not marked seen unshown');
  assert.equal(shouldOpenCoordinatorIntro({ ready: true, seen: undefined, empty: false }), false,
    'an unknown seen state is not a first visit');
});
