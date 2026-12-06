import { createInstance } from 'i18next';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { initReactI18next } from 'react-i18next';
import type { QueuedPrompt, SteeringPrompt } from 'cairnly-runtime-bindings/types';
import { currentSteerRefusal, QueuedPrompts, steerRefusalKey } from '../src/renderer/src/features/chat/components/queued-prompts.tsx';

await createInstance().use(initReactI18next).init({
  lng: 'en',
  resources: { en: { chat: {
    composer_queued_count: '{{count}} queued',
    composer_queued_hint: 'Sends after this reply',
    composer_steering_pending: 'Sends at next step',
    composer_queue_paused: 'Paused',
    composer_resume_queue: 'Resume',
  } } },
});

const steering = (source: SteeringPrompt['source'], state: SteeringPrompt['state']): SteeringPrompt => ({
  steering_id: `${source}-${state}`,
  source,
  state,
  prompt: source === 'system' ? 'Task bg_1 completed.' : 'Use the revised requirement',
  created_at: '2026-10-05T00:00:00Z',
});

function render(steeringPrompts: SteeringPrompt[], queuedPrompts: QueuedPrompt[] = []) {
  return renderToStaticMarkup(React.createElement(QueuedPrompts, {
    queuedPrompts, steeringPrompts, isBusy: true,
  }));
}

test('system steering alone leaves no composer queue panel', () => {
  assert.equal(render([steering('system', 'pending'), steering('system', 'applied')]), '');
});

test('steered user messages wait as pending bubbles; system steering stays hidden', () => {
  const html = render([steering('system', 'pending'), steering('user', 'pending'), steering('system', 'applied')]);
  assert.match(html, /data-steering-prompt="user-pending"/);
  assert.match(html, /data-variant="pending"[^>]*data-align="start"/);
  assert.match(html, /Use the revised requirement/);
  assert.match(html, /Sends at next step/);
  assert.doesNotMatch(html, /system-pending|system-applied|Task bg_1/);
});

test('a steered user message leaves the composer once a model request takes it', () => {
  // From then on the transcript shows it as the user's message.
  assert.equal(render([steering('user', 'applied')]), '');
  const html = render([steering('user', 'applied'), steering('user', 'pending')]);
  assert.match(html, /data-steering-prompt="user-pending"/);
  assert.doesNotMatch(html, /user-applied/);
});

test('pending bubbles read in delivery order: steered messages before queued ones', () => {
  const html = render([steering('user', 'pending')], [{
    queue_id: 'queued-user', chat_id: 'chat', prompt: 'Next task',
    created_at: '2026-10-05T00:00:00Z', position: 1,
  }]);
  assert.ok(html.indexOf('data-steering-prompt') < html.indexOf('data-queued-prompt'));
  assert.match(html, /Sends after this reply/);
});

const queuedItem: QueuedPrompt = {
  queue_id: 'queued-user', chat_id: 'chat', prompt: 'Next task',
  created_at: '2026-10-05T00:00:00Z', position: 1,
};

function renderHeld(isBusy: boolean, steeringPrompts: SteeringPrompt[] = [], queuedPrompts = [queuedItem]) {
  return renderToStaticMarkup(React.createElement(QueuedPrompts, {
    queuedPrompts, steeringPrompts, isBusy, held: true, onResume: () => {},
  }));
}

test('after Stop the queue reads as paused until Resume, even while a new message runs', () => {
  for (const isBusy of [false, true]) {
    const html = renderHeld(isBusy);
    assert.match(html, /data-queue-paused/);
    assert.match(html, /1 queued · Paused/);
    assert.match(html, /Resume/);
    assert.match(html, /data-queue-state="paused"/);
    assert.doesNotMatch(html, /Sends after this reply/, 'A held prompt does not send after this reply');
  }
});

test('Steer now needs a running turn: a held queue offers it only while a new message runs', () => {
  const steerable = (isBusy: boolean) => renderToStaticMarkup(React.createElement(QueuedPrompts, {
    queuedPrompts: [queuedItem], isBusy, held: true, onResume: () => {},
    onSteer: async () => ({ steered: true }),
  }));
  assert.doesNotMatch(steerable(false), /data-steer-prompt/);
  assert.match(steerable(true), /data-steer-prompt="queued-user"/);
});

test('a message steered before Stop waits with the queue; a running turn takes it', () => {
  const idle = renderHeld(false, [steering('user', 'pending')], []);
  assert.match(idle, /data-steering-state="held"/);
  assert.match(idle, /1 queued · Paused/);
  const running = renderHeld(true, [steering('user', 'pending')], []);
  assert.match(running, /Sends at next step/);
  assert.doesNotMatch(running, /data-queue-paused/);
});

const wakeup: QueuedPrompt = {
  queue_id: 'queued-wakeup', chat_id: 'chat', prompt: 'Worker completed: API review',
  runtime_event: { kind: 'manager_worker_feedback', event_id: 'feedback-1', summary: 'Worker completed: API review' },
  created_at: '2026-10-05T00:00:00Z', position: 2,
};

test('runtime wakeups wait without bubbles; only the user\'s messages show', () => {
  assert.equal(render([], [wakeup]), '', 'A queue of wakeups alone shows nothing');
  const html = render([], [queuedItem, wakeup]);
  assert.match(html, /data-queued-prompt="queued-user"/);
  assert.doesNotMatch(html, /queued-wakeup|Worker completed/);
});

test('after Stop, held wakeups count as paused so the queue can be resumed', () => {
  const html = renderHeld(true, [], [wakeup]);
  assert.match(html, /1 queued · Paused/);
  assert.match(html, /Resume/);
  assert.doesNotMatch(html, /data-queued-prompt|Worker completed/);
  assert.match(renderHeld(false, [], [queuedItem, wakeup]), /2 queued · Paused/);
});

test('ordinary queued prompts remain visible alongside hidden system steering', () => {
  const html = render([steering('system', 'applied')], [{
    queue_id: 'queued-user', chat_id: 'chat', prompt: 'Next task',
    created_at: '2026-10-05T00:00:00Z', position: 1,
  }]);
  assert.match(html, /data-queued-prompt="queued-user"/);
  assert.match(html, /Next task/);
  assert.doesNotMatch(html, /data-steering-prompt|Task bg_1/);
});


test('a refused Steer now explains itself with the reason the Runtime gave', () => {
  assert.equal(steerRefusalKey({ steered: false, reason: 'images_need_scratchpad' }), 'composer_steer_refused_images');
  for (const reason of ['scratchpad_unavailable', 'scratchpad_reference_not_in_prompt', 'scratchpad_reference_missing']) {
    assert.equal(steerRefusalKey({ steered: false, reason }), 'composer_steer_refused_attachment', reason);
  }
  assert.equal(steerRefusalKey({ steered: false, reason: 'not_queued' }), 'composer_steer_refused_started');
  assert.equal(steerRefusalKey({ steered: false, reason: 'unavailable' }), 'composer_steer_refused_unavailable');
  // An older Runtime sends only a message; an unknown code falls back too.
  assert.equal(steerRefusalKey({ steered: false, error: 'Attach images through Scratchpad before steering.' }), 'composer_steer_failed');
  assert.equal(steerRefusalKey({ steered: false, reason: 'something_new' }), 'composer_steer_failed');
});

test('every refusal explanation is translated', () => {
  const reasons = ['images_need_scratchpad', 'scratchpad_unavailable', 'scratchpad_reference_not_in_prompt',
    'scratchpad_reference_missing', 'not_queued', 'unavailable', undefined];
  for (const locale of ['en', 'zh-CN']) {
    const strings = JSON.parse(readFileSync(new URL(`../../../packages/localization/renderer/${locale}/chat.json`, import.meta.url), 'utf8'));
    for (const reason of reasons) {
      const key = steerRefusalKey({ steered: false, reason });
      assert.equal(typeof strings[key], 'string', `${locale} ${key}`);
    }
  }
});

test('a refusal disappears once the queue it described changes', () => {
  const queue = (...ids: string[]) => ids.map((queue_id) => ({ queue_id }));
  const refusal = { queueId: 'q1', key: 'composer_steer_refused_images', queueKey: 'q1\nq2' };
  assert.equal(currentSteerRefusal(refusal, queue('q1', 'q2')), refusal, 'still queued: still explained');
  assert.equal(currentSteerRefusal(refusal, queue('q2')), null, 'the prompt ran as its own turn');
  assert.equal(currentSteerRefusal(refusal, queue('q1', 'q2', 'q3')), null, 'another prompt was queued');
  assert.equal(currentSteerRefusal(refusal, queue()), null);
  assert.equal(currentSteerRefusal(null, queue('q1')), null);
  // "Already started": shown against the queue as it was when the answer came.
  const started = { queueId: 'q9', key: 'composer_steer_refused_started', queueKey: 'q1' };
  assert.equal(currentSteerRefusal(started, queue('q1')), started);
});

test('attachment tokens become chips instead of raw text in a pending bubble', async () => {
  const { pendingPromptText } = await import('../src/renderer/src/features/chat/components/pending-attachments.tsx');
  const refs = [{ scratch_type: 'file' as const, ref_id: 'ref_pendingfile1' }];
  assert.equal(pendingPromptText('Inspect scratch:file:ref_pendingfile1 please', refs), 'Inspect please');
  assert.equal(pendingPromptText('scratch:file:ref_pendingfile1 ', refs), '', 'an attachment-only message has no text');
  assert.equal(pendingPromptText('No attachments here', undefined), 'No attachments here');
});

test('a pending bubble shows its attachments, even before their names load', async () => {
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
  const refs = [{ scratch_type: 'file' as const, ref_id: 'ref_pendingfile2' }];
  const html = renderToStaticMarkup(React.createElement(QueryClientProvider, { client: new QueryClient() },
    React.createElement(QueuedPrompts, {
      isBusy: true,
      queuedPrompts: [{
        queue_id: 'q-attached', chat_id: 'chat', prompt: 'Review scratch:file:ref_pendingfile2',
        scratch_draft_id: 'draft_pendingtest', scratch_refs: refs,
        created_at: '2026-10-12T00:00:00Z', position: 1,
      } as QueuedPrompt],
      steeringPrompts: [{
        ...steering('user', 'pending'), prompt: 'scratch:file:ref_pendingfile2 ',
        scratch_draft_id: 'draft_pendingtest', scratch_refs: refs,
      }],
    })));
  assert.doesNotMatch(html, /scratch:file:ref_pendingfile2/, 'no raw token reaches the bubble');
  assert.match(html, />Review</);
  // Without a loaded draft, each message still says it carries an attachment.
  assert.equal((html.match(/data-pending-attachments/g) ?? []).length, 2);
});
