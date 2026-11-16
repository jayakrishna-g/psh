import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CHAT_MODES,
  DEFAULT_TASK_CHAT_MODE,
  chatModeHint,
  chatModeLabel,
  chatModeOf,
  type ScheduledTask,
} from '../src/renderer/src/features/scheduled-tasks/types.ts';

function task(over: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: 't1',
    workspace_id: 'ws_1',
    title: 'a task',
    prompt: 'do the thing',
    schedule_type: 'interval',
    interval_seconds: 3600,
    cron_expression: null,
    execute_at: null,
    timezone: 'America/Los_Angeles',
    llm_id: null,
    permission_mode: null,
    workspace_label: 'General 1',
    delivery: 'notify',
    notify_desktop: true,
    status: 'active',
    execution_count: 0,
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

test('a task made before the choice existed reads as a new chat per run', () => {
  // The runtime defaults the column to "new"; a task payload from an older
  // runtime simply has no key at all. Both must mean the behaviour those
  // tasks actually had, never "reuse a chat".
  assert.equal(chatModeOf(task()), 'new');
  assert.equal(chatModeOf(task({ chat_mode: undefined as never })), 'new');
  assert.equal(DEFAULT_TASK_CHAT_MODE, 'new');
});

test('every chat mode has a label and a hint, and none are empty', () => {
  assert.deepEqual(
    CHAT_MODES.map((mode) => mode.value),
    ['new', 'same', 'branch'],
  );
  for (const mode of CHAT_MODES) {
    assert.ok(mode.label.trim(), `${mode.value} has no label`);
    assert.ok(mode.hint.trim(), `${mode.value} has no hint`);
    assert.equal(chatModeLabel(mode.value), mode.label);
    assert.equal(chatModeHint(mode.value), mode.hint);
  }
});

test('a label is always readable, even for a mode this build does not know', () => {
  // A newer runtime may send a mode a older desktop has never heard of.
  assert.equal(chatModeLabel('same'), 'Same chat');
  assert.equal(chatModeLabel('future-mode'), 'future-mode');
});

test('the hints say what the run actually does, not just its name', () => {
  // The one distinction a user has to get right: "same" carries history
  // forward, "branch" keeps the earlier chat as it was.
  assert.match(chatModeHint('same'), /same chat|one chat/i);
  assert.match(chatModeHint('branch'), /branch|cop/i);
  assert.match(chatModeHint('new'), /new chat|fresh/i);
});
