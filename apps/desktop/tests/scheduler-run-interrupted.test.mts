/**
 * A run cut short is neither finished nor failed, and the desktop has to be
 * able to say so.
 *
 * The runtime emits `outcome: "interrupted"` when the host sleeps mid-run
 * (schemas/scheduler_events.py). The desktop's own event declared only
 * success and error, so the validator rejected the payload outright and the
 * notification vanished -- and where it did get through, anything that was
 * not `error` was folded into `success`, telling the user that work had
 * completed which had not.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { isSchedulerRunCompletedNotificationEvent } from '../src/shared/notification-events.ts';

const base = {
  type: 'scheduler.run.completed' as const,
  id: 'scheduler:task_1:chat_1',
  occurredAt: 1_700_000_000_000,
  workspaceId: 'ws_1',
  chatId: 'chat_1',
  chatTitle: 'Nightly report',
};

test('the validator accepts every outcome the runtime can emit', () => {
  for (const outcome of ['success', 'error', 'interrupted']) {
    assert.equal(
      isSchedulerRunCompletedNotificationEvent({ ...base, outcome }),
      true,
      `${outcome} was rejected, so that notification would be dropped entirely`,
    );
  }
});

test('the validator still rejects an outcome the runtime cannot emit', () => {
  assert.equal(isSchedulerRunCompletedNotificationEvent({ ...base, outcome: 'running' }), false);
  assert.equal(isSchedulerRunCompletedNotificationEvent({ ...base, outcome: undefined }), false);
});
