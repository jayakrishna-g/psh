import assert from 'node:assert/strict';
import test from 'node:test';

import {
  attentionLabel,
  attentionReason,
} from '../src/renderer/src/features/scheduled-tasks/lib/task-groups.ts';
import type { ScheduledTask } from '../src/renderer/src/features/scheduled-tasks/types.ts';

function task(over: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 't1',
    workspace_id: 'ws_1',
    title: 'weather of san diego',
    prompt: 'weather',
    schedule_type: 'interval',
    interval_seconds: 3600,
    cron_expression: null,
    execute_at: null,
    timezone: 'America/Los_Angeles',
    llm_id: 'glm_5_2_fast',
    permission_mode: null,
    workspace_label: 'General 2',
    delivery: 'notify',
    notify_desktop: true,
    status: 'active',
    execution_count: 4,
    last_run_at: null,
    last_chat_id: null,
    next_run_at: null,
    consecutive_failures: 0,
    last_error: null,
    last_error_at: null,
    created_at: null,
    updated_at: null,
    ...over,
  } as ScheduledTask;
}

test('a healthy active task is asking nothing of you', () => {
  assert.equal(attentionReason(task()), null);
});

test('the states a plain "Active" badge hid all count as needing you', () => {
  assert.equal(attentionReason(task({ awaiting_input: true })), 'awaiting_input');
  assert.equal(attentionReason(task({ consecutive_failures: 2 })), 'failing');
  assert.equal(attentionReason(task({ status: 'failed' })), 'auto_paused');
  assert.equal(attentionReason(task({ workspace_unavailable_reason: 'The workspace folder is missing: C:/gone.' })), 'workspace_unavailable');
});

test('auto-paused is not the same as paused', () => {
  // status "failed" is the scheduler having given up; a task somebody paused
  // on purpose is asking nothing of anyone.
  assert.equal(attentionReason(task({ status: 'failed' })), 'auto_paused');
  assert.equal(attentionReason(task({ status: 'paused' })), null);
});

test('a question outranks the other reasons to look at a task', () => {
  // A failing task with a run stopped on an approval: the approval is the one
  // the reader can act on right now.
  const stuck = task({ awaiting_input: true, consecutive_failures: 3 });
  assert.equal(attentionReason(stuck), 'awaiting_input');
});

test('a finished task never asks to be fixed', () => {
  // Its workspace being gone changes nothing — nothing will run again.
  assert.equal(attentionReason(task({ status: 'completed', workspace_unavailable_reason: 'gone' })), null);
  assert.equal(
    attentionReason(task({ status: 'completed', consecutive_failures: 3 })),
    null,
  );
});

test('the label counts down to the auto-pause rather than just saying "failing"', () => {
  assert.equal(attentionLabel('failing', task({ consecutive_failures: 2 })), '2 of 5 failures');
  assert.equal(attentionLabel('awaiting_input', task()), 'Waiting for you');
  assert.equal(attentionLabel('auto_paused', task()), 'Paused after failures');
  assert.equal(attentionLabel('workspace_unavailable', task()), 'Workspace gone');
});
