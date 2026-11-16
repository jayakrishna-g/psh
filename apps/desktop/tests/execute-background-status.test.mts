import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  BACKGROUND_CONTROL_DELAY_MS,
  BACKGROUND_COUNTDOWN_WINDOW_S,
  backgroundCountdownSeconds,
  executeBackgroundStatus,
  findOwnBackgroundTask,
} from '../src/renderer/src/features/chat/components/message-bubble/tool-ui/execute-background-status.ts';

const NOW = 1_900_000_000_000;
const shell = (extra: Record<string, unknown>) => ({
  running: false, stopped: false, exit_code: 0, started_at: NOW / 1000 - 75, ...extra,
});

test('a handed-off command follows the shell it became', () => {
  assert.deepEqual(executeBackgroundStatus(null, NOW), { kind: 'pending' },
    'before the first task snapshot the card says only that it was sent');
  assert.deepEqual(executeBackgroundStatus(shell({ running: true, exit_code: null }), NOW),
    { kind: 'running', elapsed: '1m 15s' });
  assert.deepEqual(executeBackgroundStatus(shell({}), NOW), { kind: 'finished' });
  assert.deepEqual(executeBackgroundStatus(shell({ exit_code: 7 }), NOW), { kind: 'failed', code: 7 });
});

test('a stopped shell reads as stopped, not as a failure of its own', () => {
  // A stop ends the tree with a signal status; that is the user's or the
  // Runtime's action, not the command failing.
  assert.deepEqual(executeBackgroundStatus(shell({ stopped: true, exit_code: -15 }), NOW), { kind: 'stopped' });
  assert.deepEqual(executeBackgroundStatus(shell({ stopped: true, exit_code: 0 }), NOW), { kind: 'stopped' });
});

test('a command a Runtime restart interrupted says so instead of waiting forever', () => {
  // After a restart the shell is gone; only its restart record is left.
  assert.deepEqual(executeBackgroundStatus(null, NOW, { still_running: false }), { kind: 'interrupted', stillRunning: false });
  assert.deepEqual(executeBackgroundStatus(null, NOW, { still_running: true }), { kind: 'interrupted', stillRunning: true });
  assert.deepEqual(executeBackgroundStatus(null, NOW, null), { kind: 'pending' });
  // A live shell of this call always wins over an older record.
  assert.deepEqual(executeBackgroundStatus(shell({}), NOW, { still_running: true }), { kind: 'finished' });
});

test('a running shell without a start time never shows a negative or missing duration', () => {
  assert.deepEqual(executeBackgroundStatus(shell({ running: true, started_at: null }), NOW),
    { kind: 'running', elapsed: '1s' });
  assert.deepEqual(executeBackgroundStatus(shell({ running: true, started_at: NOW / 1000 + 5 }), NOW),
    { kind: 'running', elapsed: '1s' }, 'server clock ahead of the client');
});

test('the automatic handoff is announced only shortly before it happens', () => {
  const seconds = NOW / 1000;
  assert.equal(backgroundCountdownSeconds(seconds + 60, NOW), null, 'a fresh command shows no countdown');
  assert.equal(backgroundCountdownSeconds(seconds + BACKGROUND_COUNTDOWN_WINDOW_S + 1, NOW), null);
  assert.equal(backgroundCountdownSeconds(seconds + BACKGROUND_COUNTDOWN_WINDOW_S, NOW), BACKGROUND_COUNTDOWN_WINDOW_S);
  assert.equal(backgroundCountdownSeconds(seconds + 12.2, NOW), 13, 'rounds up so it never reads 0s early');
  assert.equal(backgroundCountdownSeconds(seconds - 3, NOW), 0, 'a late handoff holds at 0s instead of counting negative');
  for (const missing of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(backgroundCountdownSeconds(missing, NOW), null);
  }
});

test('the control waits long enough that quick commands never flash it', () => {
  assert.ok(BACKGROUND_CONTROL_DELAY_MS >= 2_000 && BACKGROUND_CONTROL_DELAY_MS <= 5_000);
});

test('a waited-for subagent row offers the same handoff and says when it is in background', () => {
  for (const locale of ['en', 'zh-CN']) {
    const strings = JSON.parse(readFileSync(new URL(`../../../packages/localization/renderer/${locale}/chat.json`, import.meta.url), 'utf8'));
    for (const key of ['subagent_background_tooltip', 'subagent_background_failed', 'subagent_in_background']) {
      assert.equal(typeof strings[key], 'string', `${locale} ${key}`);
    }
  }
});

test('cards and the Tasks panel show work a restart interrupted, and a survivor by its pid', () => {
  for (const locale of ['en', 'zh-CN']) {
    const strings = JSON.parse(readFileSync(new URL(`../../../packages/localization/renderer/${locale}/chat.json`, import.meta.url), 'utf8'));
    for (const key of ['tasks_status_interrupted', 'tasks_still_running', 'tasks_interrupted_hint', 'tasks_interrupted_still_running_hint']) {
      assert.equal(typeof strings[key], 'string', `${locale} ${key}`);
    }
    assert.match(strings.tasks_still_running, /\{\{pid\}\}/);
  }
});

test('every new execute string exists in English and Chinese', () => {
  const keys = [
    'execute_background_tooltip', 'execute_background_in', 'execute_background_running',
    'execute_background_finished', 'execute_background_failed_exit', 'execute_background_stopped',
    'execute_background_open',
  ];
  for (const locale of ['en', 'zh-CN']) {
    const strings = JSON.parse(readFileSync(new URL(`../../../packages/localization/renderer/${locale}/chat.json`, import.meta.url), 'utf8'));
    for (const key of keys) assert.equal(typeof strings[key], 'string', `${locale} ${key}`);
    assert.match(strings.execute_background_in, /\{\{time\}\}/);
    assert.match(strings.execute_background_running, /\{\{elapsed\}\}/);
    assert.match(strings.execute_background_failed_exit, /\{\{code\}\}/);
  }
});

test('a card follows only the shell its own call started, even when an ID is reused', () => {
  const tasks = [
    { shell_id: 'bg_1', tool_call_id: 'call-new' },
    { shell_id: 'bg_2', tool_call_id: null },
  ];
  // After a backend rebuild, bg_1 belongs to a newer call.
  assert.equal(findOwnBackgroundTask(tasks, 'bg_1', 'call-old'), null);
  assert.equal(findOwnBackgroundTask(tasks, 'bg_1', 'call-new'), tasks[0]);
  // Older Runtimes report no tool call; the ID is all there is.
  assert.equal(findOwnBackgroundTask(tasks, 'bg_2', 'call-any'), tasks[1]);
  assert.equal(findOwnBackgroundTask(tasks, 'bg_9', 'call-new'), null);
  assert.equal(findOwnBackgroundTask(undefined, 'bg_1', 'call-new'), null);
  assert.equal(findOwnBackgroundTask(tasks, null, 'call-new'), null);
});
