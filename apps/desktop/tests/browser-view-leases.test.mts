import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AGENT_HOLDER,
  BrowserViewLeases,
  PANEL_HOLDER,
} from '../src/main/services/browser/BrowserViewLeases.ts';

/** Let the deferred zero-check run. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function leases() {
  const relinquished: string[] = [];
  const subject = new BrowserViewLeases((id) => relinquished.push(id));
  return { subject, relinquished };
}

test('a view is relinquished once its last holder lets go', async () => {
  const { subject, relinquished } = leases();
  subject.acquire('view-1', PANEL_HOLDER);

  subject.release('view-1', PANEL_HOLDER);
  await tick();

  assert.deepEqual(relinquished, ['view-1']);
});

test('a view survives while any holder remains', async () => {
  const { subject, relinquished } = leases();
  subject.acquire('view-1', PANEL_HOLDER);
  subject.acquire('view-1', 'agent:call-1');

  subject.release('view-1', PANEL_HOLDER);
  await tick();

  // The agent is still driving it, so it must not be torn down under the call.
  assert.deepEqual(relinquished, []);
  assert.deepEqual(subject.holdersOf('view-1'), ['agent:call-1']);

  subject.release('view-1', 'agent:call-1');
  await tick();
  assert.deepEqual(relinquished, ['view-1']);
});

test('holders are idempotent, so re-registering cannot leak a count', async () => {
  const { subject, relinquished } = leases();
  // A panel that re-registers — returning to a chat, or a React remount —
  // acquires again. With a plain refcount that second count would never be
  // dropped and the view would outlive its panel forever.
  subject.acquire('view-1', PANEL_HOLDER);
  subject.acquire('view-1', PANEL_HOLDER);
  subject.acquire('view-1', PANEL_HOLDER);

  subject.release('view-1', PANEL_HOLDER);
  await tick();

  assert.deepEqual(relinquished, ['view-1']);
});

test('handing a view between surfaces does not tear it down in between', async () => {
  const { subject, relinquished } = leases();
  subject.acquire('view-1', 'panel:left');

  // Dockview moves a tab by removing it and adding it back; the release lands
  // before the acquire. A synchronous teardown would destroy the page mid-move.
  subject.release('view-1', 'panel:left');
  subject.acquire('view-1', 'panel:right');
  await tick();

  assert.deepEqual(relinquished, []);
  assert.equal(subject.isHeld('view-1'), true);
});

test('releasing a holder that never held is a no-op', async () => {
  const { subject, relinquished } = leases();
  subject.acquire('view-1', PANEL_HOLDER);

  subject.release('view-1', 'agent:never-acquired');
  await tick();

  assert.deepEqual(relinquished, []);
  assert.equal(subject.isHeld('view-1'), true);
});

test('releaseAll relinquishes regardless of how many hold it', async () => {
  const { subject, relinquished } = leases();
  subject.acquire('view-1', PANEL_HOLDER);
  subject.acquire('view-1', 'agent:call-1');

  subject.releaseAll('view-1');
  await tick();

  assert.deepEqual(relinquished, ['view-1']);
});

test('forget drops a view that is already gone without tearing it down again', async () => {
  const { subject, relinquished } = leases();
  subject.acquire('view-1', PANEL_HOLDER);

  // The page crashed: the resource is gone, so teardown would be pointless.
  subject.forget('view-1');
  await tick();

  assert.deepEqual(relinquished, []);
  assert.equal(subject.isHeld('view-1'), false);
});

test('forget cancels a release that was already queued', async () => {
  const { subject, relinquished } = leases();
  subject.acquire('view-1', PANEL_HOLDER);
  subject.release('view-1', PANEL_HOLDER);

  // Crashed in the same turn the last holder let go.
  subject.forget('view-1');
  await tick();

  assert.deepEqual(relinquished, []);
});

test('views are tracked independently', async () => {
  const { subject, relinquished } = leases();
  subject.acquire('view-1', PANEL_HOLDER);
  subject.acquire('view-2', PANEL_HOLDER);

  subject.release('view-1', PANEL_HOLDER);
  await tick();

  assert.deepEqual(relinquished, ['view-1']);
  assert.deepEqual(subject.held(), ['view-2']);
});

// ── The scenarios that were bugs ────────────────────────────────────────────

test('a chat switch does not tear the view down', async () => {
  const { subject, relinquished } = leases();
  subject.acquire('chat-1::tab-a', PANEL_HOLDER);

  // Switching chats unmounts the side panel, which hides the view but does NOT
  // remove the panel — so the lease is untouched and the page stays alive for
  // that chat's agent. Nothing releases here; that is the point.
  await tick();

  assert.deepEqual(relinquished, []);
  assert.equal(subject.isHeld('chat-1::tab-a'), true);
});

test('closing a tab mid agent call defers teardown until the call finishes', async () => {
  const { subject, relinquished } = leases();
  subject.acquire('chat-1::tab-a', PANEL_HOLDER);
  subject.acquire('chat-1::tab-a', AGENT_HOLDER);

  // User closes the tab while a tool call is in flight. Destroying the page now
  // would pull it out from under CDP.
  subject.release('chat-1::tab-a', PANEL_HOLDER);
  await tick();
  assert.deepEqual(relinquished, [], 'must not destroy under a live tool call');

  subject.release('chat-1::tab-a', AGENT_HOLDER);
  await tick();
  assert.deepEqual(relinquished, ['chat-1::tab-a'], 'and then it goes');
});

test('concurrent agent calls hold the view once and release it once', async () => {
  const { subject, relinquished } = leases();
  subject.acquire('chat-1::tab-a', PANEL_HOLDER);
  // Two tool calls in flight: the holder name is shared, so the manager's own
  // depth counter decides when to drop it.
  subject.acquire('chat-1::tab-a', AGENT_HOLDER);
  subject.acquire('chat-1::tab-a', AGENT_HOLDER);
  subject.release('chat-1::tab-a', AGENT_HOLDER);

  subject.release('chat-1::tab-a', PANEL_HOLDER);
  await tick();

  assert.deepEqual(relinquished, ['chat-1::tab-a']);
});
