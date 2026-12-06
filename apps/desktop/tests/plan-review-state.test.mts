import assert from 'node:assert/strict';
import test from 'node:test';

import type { StructuredMessage } from '../../../packages/runtime-bindings/src/chat/structured.ts';
import {
  defaultPlanHarness,
  planReviewStateFromMessages,
  resolvePlanReady,
} from '../src/renderer/src/features/chat/plan-review-state.ts';

function plan(id: string, isActive: boolean): StructuredMessage {
  return {
    id,
    role: 'plan',
    content: `Plan ${id}`,
    contentParts: [{ type: 'text', content: `Plan ${id}` }],
    plan: { slug: id, name: id, isActive },
  };
}

test('plan review state prefers the latest hydrated plan', () => {
  assert.equal(planReviewStateFromMessages(undefined), null);
  assert.equal(planReviewStateFromMessages([]), null);
  assert.equal(planReviewStateFromMessages([plan('old', true), plan('new', false)]), false);
  assert.equal(planReviewStateFromMessages([plan('old', false), plan('new', true)]), true);
});

test('a plan defaults to the agent that wrote it, while that agent can run', () => {
  const harnesses = [
    { id: 'cairnly', label: 'Cairnly', kind: 'native', available: true, reason: null },
    { id: 'codex', label: 'Codex', kind: 'acp', available: true, reason: null },
    { id: 'claude', label: 'Claude', kind: 'acp', available: false, reason: 'missing' },
  ];
  assert.equal(defaultPlanHarness('codex', 'cairnly', harnesses), 'codex');
  assert.equal(defaultPlanHarness('claude', 'cairnly', harnesses), 'cairnly');
  assert.equal(defaultPlanHarness(null, 'codex', harnesses), 'codex');
});

test('durable chat summary is the fallback until messages are hydrated', () => {
  assert.equal(resolvePlanReady(undefined, 'ready-plan'), true);
  assert.equal(resolvePlanReady(undefined, null), false);
  assert.equal(resolvePlanReady([plan('accepted', false)], 'stale-ready-plan'), false);
});
