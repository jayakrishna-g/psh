import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isOnboardingStepDone,
  isOnboardingStepUnlocked,
} from '../src/renderer/src/features/onboarding/components/onboarding-navigation.ts';

const steps = [
  { itemIds: ['runtime-ready'] },
  { itemIds: ['account-login'] },
];

test('onboarding side navigation blocks future steps while an earlier required step is pending', () => {
  const items = [
    { id: 'runtime-ready', required: true, status: 'pending' },
    { id: 'account-login', required: true, status: 'pending' },
  ];

  assert.equal(isOnboardingStepUnlocked(steps, items, 0), true);
  assert.equal(isOnboardingStepUnlocked(steps, items, 1), false);
});

test('onboarding side navigation unlocks later steps as required steps complete', () => {
  const items = [
    { id: 'runtime-ready', required: true, status: 'complete' },
    { id: 'account-login', required: true, status: 'complete' },
  ];

  assert.equal(isOnboardingStepUnlocked(steps, items, 0), true);
  assert.equal(isOnboardingStepUnlocked(steps, items, 1), true);
});

test('onboarding side navigation only shows completion from live step status', () => {
  assert.equal(isOnboardingStepDone({ itemIds: ['runtime-ready'], status: 'complete' }), true);
  assert.equal(isOnboardingStepDone({ itemIds: ['runtime-ready'], status: 'blocked' }), false);
  assert.equal(isOnboardingStepDone({ itemIds: ['runtime-ready'], status: 'pending' }), false);
});
