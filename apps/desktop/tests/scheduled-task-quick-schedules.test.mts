import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
  MORNING_HOUR,
  MORNING_MINUTE,
  TONIGHT_HOUR,
  nextOccurrence,
  quickSchedules,
} from '../src/renderer/src/features/scheduled-tasks/lib/quick-schedules.js';

const at = (iso: string) => new Date(iso);

test('tonight means today when the hour is still ahead', () => {
  const now = at('2026-10-22T19:00:00');
  const when = nextOccurrence(TONIGHT_HOUR, 0, now);
  assert.equal(when.getDate(), now.getDate());
  assert.equal(when.getHours(), TONIGHT_HOUR);
  assert.equal(when.getMinutes(), 0);
});

test('tonight rolls to tomorrow once the hour has passed', () => {
  // 23:30 is past 22:00. Scheduling into the past would fire immediately and
  // read as overdue, which is not what "tonight" was asked for.
  const now = at('2026-10-22T23:30:00');
  const when = nextOccurrence(TONIGHT_HOUR, 0, now);
  assert.equal(when.getDate(), now.getDate() + 1);
  assert.equal(when.getHours(), TONIGHT_HOUR);
});

test('the boundary minute counts as passed', () => {
  const now = at('2026-10-22T22:00:00');
  const when = nextOccurrence(TONIGHT_HOUR, 0, now);
  assert.equal(when.getDate(), now.getDate() + 1);
});

test('the morning option is the next 08:30, not always tomorrow', () => {
  // Chosen at 06:00, "before my day starts" means in two and a half hours.
  // It used to mean twenty-six, with a hint that said only "by 08:30".
  const early = quickSchedules(at('2026-10-22T06:00:00'))[1];
  assert.equal(early.label, 'Before my day starts');
  assert.equal(new Date(early.fields.execute_at!).getDate(), 22);

  // Past it, the occurrence rolls and the label says which day it lands on.
  for (const iso of ['2026-10-22T09:00:00', '2026-10-22T23:59:00']) {
    const option = quickSchedules(at(iso))[1];
    assert.equal(option.label, 'Before tomorrow starts', iso);
    const when = new Date(option.fields.execute_at!);
    assert.equal(when.getDate(), 23, iso);
    assert.equal(when.getHours(), MORNING_HOUR, iso);
    assert.equal(when.getMinutes(), MORNING_MINUTE, iso);
  }
});

test('the label says tomorrow night when tonight has gone', () => {
  assert.equal(quickSchedules(at('2026-10-22T19:00:00'))[0].label, 'Tonight');
  assert.equal(quickSchedules(at('2026-10-22T23:30:00'))[0].label, 'Tomorrow night');
});

test('every option carries a schedule the runtime can hold', () => {
  const options = quickSchedules(at('2026-10-22T12:00:00'));
  assert.equal(options.length, 4);
  for (const option of options) {
    assert.ok(option.label.length > 0, option.id);
    assert.ok(option.hint.length > 0, option.id);
    const { schedule_type: type } = option.fields;
    assert.ok(['one_time', 'cron', 'interval', 'manual'].includes(type), `${option.id}: ${type}`);
    if (type === 'one_time') {
      assert.ok(option.fields.execute_at, option.id);
      // A one-time run must be in the future, or it is born overdue.
      assert.ok(Date.parse(option.fields.execute_at!) > at('2026-10-22T12:00:00').getTime(), option.id);
    }
    if (type === 'cron') {
      assert.equal(option.fields.cron_expression?.split(' ').length, 5, option.id);
    }
  }
});

test('the recurring options use the same clock as the one-off ones', () => {
  const options = quickSchedules(at('2026-10-22T12:00:00'));
  const nightly = options.find((o) => o.id === 'every_night');
  const weekday = options.find((o) => o.id === 'every_weekday');
  assert.equal(nightly?.fields.cron_expression, `0 ${TONIGHT_HOUR} * * *`);
  assert.equal(weekday?.fields.cron_expression, `${MORNING_MINUTE} ${MORNING_HOUR} * * 1-5`);
});
