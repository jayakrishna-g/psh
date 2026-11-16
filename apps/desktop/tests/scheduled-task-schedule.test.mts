import assert from 'node:assert/strict';
import test from 'node:test';

import {
  currentDateTimeValue,
  currentTimeValue,
  describeScheduleFields,
  parseCustomSchedule,
  presetInputFromTask,
  presetToSchedule,
  nextRunLabel,
  scheduleSummary,
} from '../src/renderer/src/features/scheduled-tasks/lib/schedule.ts';
import type { ScheduledTask } from '../src/renderer/src/features/scheduled-tasks/types.ts';

function parsed(text: string) {
  const result = parseCustomSchedule(text);
  assert.equal(result.ok, true, `expected "${text}" to parse, got: ${!result.ok && result.error}`);
  return (result as { ok: true; fields: Record<string, unknown> }).fields;
}

function rejected(text: string): string {
  const result = parseCustomSchedule(text);
  assert.equal(result.ok, false, `expected "${text}" to be rejected`);
  return (result as { ok: false; error: string }).error;
}

test('plain-English intervals become interval schedules', () => {
  assert.deepEqual(parsed('every 5 minutes'), {
    schedule_type: 'interval',
    interval_seconds: 300,
  });
  // The case that motivated this: typed verbatim into the Custom field.
  assert.deepEqual(parsed('Every 5 minutes'), {
    schedule_type: 'interval',
    interval_seconds: 300,
  });
  assert.deepEqual(parsed('every 2 hours'), {
    schedule_type: 'interval',
    interval_seconds: 7200,
  });
  assert.deepEqual(parsed('hourly'), {
    schedule_type: 'interval',
    interval_seconds: 3600,
  });
  assert.deepEqual(parsed('every hour'), {
    schedule_type: 'interval',
    interval_seconds: 3600,
  });
  assert.deepEqual(parsed('every 30 mins'), {
    schedule_type: 'interval',
    interval_seconds: 1800,
  });
});

test('a bare period name anchors to the clock, not to now', () => {
  // "daily" is midnight, not 24h from whenever the task was saved.
  assert.deepEqual(parsed('daily'), {
    schedule_type: 'cron',
    cron_expression: '0 0 * * *',
  });
  assert.equal(parsed('every day').cron_expression, '0 0 * * *');
  assert.equal(parsed('weekly').cron_expression, '0 0 * * 1');
  assert.equal(parsed('every week').cron_expression, '0 0 * * 1');
  assert.equal(describeScheduleFields(parsed('daily')), 'Daily at 00:00');
  assert.equal(describeScheduleFields(parsed('weekly')), 'Mondays at 00:00');

  // An explicit count is still a rolling interval from now.
  assert.deepEqual(parsed('every 2 days'), {
    schedule_type: 'interval',
    interval_seconds: 172800,
  });
  assert.deepEqual(parsed('every 1 day'), {
    schedule_type: 'interval',
    interval_seconds: 86400,
  });
});

test('the time inputs open on the current time', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-27T12:04:59.999Z') });
  assert.match(currentTimeValue(), /^\d{2}:\d{2}$/);
  assert.match(currentDateTimeValue(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  // Always rounded *up*, so the default is never already in the past — even
  // when the current minute is itself a multiple of five.
  const at = new Date(currentDateTimeValue());
  assert.ok(at.getTime() > Date.now(), 'expected a future default');
  assert.ok(at.getTime() - Date.now() <= 5 * 60_000, 'expected it within 5 minutes');
  assert.equal(at.getMinutes() % 5, 0);
  // Local date, not UTC — the picker is a local-time control.
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  // Rounding can roll past midnight, so accept today or tomorrow.
  assert.ok(
    currentDateTimeValue().slice(0, 10) >= today,
    `expected today or later, got ${currentDateTimeValue()}`,
  );
});

test('plain-English times become cron expressions', () => {
  assert.equal(parsed('every day at 9am').cron_expression, '0 9 * * *');
  assert.equal(parsed('daily at 09:30').cron_expression, '30 9 * * *');
  assert.equal(parsed('every day at 5pm').cron_expression, '0 17 * * *');
  assert.equal(parsed('weekdays at 9am').cron_expression, '0 9 * * 1-5');
  assert.equal(parsed('every weekday at 07:15').cron_expression, '15 7 * * 1-5');
  assert.equal(parsed('every monday at 9am').cron_expression, '0 9 * * 1');
  assert.equal(parsed('fridays at 18:00').cron_expression, '0 18 * * 5');
  // Midnight is the am/pm edge case worth pinning.
  assert.equal(parsed('every day at 12am').cron_expression, '0 0 * * *');
  assert.equal(parsed('every day at 12pm').cron_expression, '0 12 * * *');
});

test('a raw cron expression still passes through untouched', () => {
  assert.deepEqual(parsed('0 9 * * 1-5'), {
    schedule_type: 'cron',
    cron_expression: '0 9 * * 1-5',
  });
  assert.equal(parsed('*/10 * * * *').cron_expression, '*/10 * * * *');
});

test('sub-minute intervals are refused before reaching the runtime', () => {
  // The runtime enforces ge=60; catching it here gives a usable message.
  assert.match(rejected('every 30 seconds'), /shortest supported interval/i);
  assert.match(rejected('every second'), /shortest supported interval/i);
});

test('unparseable input explains itself instead of leaking a cron error', () => {
  const error = rejected('whenever I feel like it');
  assert.match(error, /every 5 minutes/);
  assert.doesNotMatch(error, /Wrong number of fields/);
  assert.match(rejected(''), /cron|plain English/i);
  assert.match(rejected('every day at 99pm'), /Could not read the time/);
});

test('an interval task round-trips into editable Custom text', () => {
  const task = {
    schedule_type: 'interval',
    interval_seconds: 300,
    cron_expression: null,
    execute_at: null,
  } as ScheduledTask;
  const input = presetInputFromTask(task);
  assert.equal(input.preset, 'custom_cron');
  assert.equal(input.customSchedule, 'every 5 minutes');
  // ...and parses back to exactly what it came from.
  assert.deepEqual(parsed(input.customSchedule), {
    schedule_type: 'interval',
    interval_seconds: 300,
  });
});

test('editing a one-time task does not move it', () => {
  // The stored value is an absolute UTC instant. Its ISO text carries UTC
  // digits, so slicing them into a datetime-local input -- which the browser
  // reads back as local time -- shifted the schedule by the UTC offset every
  // time the task was opened and saved.
  const instant = '2026-08-30T16:00:00+00:00';
  const task = {
    schedule_type: 'one_time',
    interval_seconds: null,
    cron_expression: null,
    execute_at: instant,
  } as ScheduledTask;

  const input = presetInputFromTask(task);
  // The form shows the same moment in the reader's own clock.
  assert.equal(new Date(input.executeAt).getTime(), new Date(instant).getTime());

  // Saving an untouched form stores the instant it started from.
  const saved = presetToSchedule(input);
  assert.equal(saved.ok, true);
  assert.equal(
    new Date((saved as { fields: { execute_at: string } }).fields.execute_at).getTime(),
    new Date(instant).getTime(),
  );

  // And a second edit cycle does not drift either.
  const again = presetToSchedule(
    presetInputFromTask({ ...task, execute_at: (saved as { fields: { execute_at: string } }).fields.execute_at }),
  );
  assert.equal(
    new Date((again as { fields: { execute_at: string } }).fields.execute_at).getTime(),
    new Date(instant).getTime(),
  );
});

test('a missing or unparseable one-time value leaves the field empty', () => {
  const base = { schedule_type: 'one_time', interval_seconds: null, cron_expression: null };
  assert.equal(presetInputFromTask({ ...base, execute_at: null } as ScheduledTask).executeAt, '');
  assert.equal(presetInputFromTask({ ...base, execute_at: 'not-a-date' } as ScheduledTask).executeAt, '');
});

test('the form preview describes what was parsed', () => {
  assert.equal(describeScheduleFields(parsed('every 5 minutes')), 'Every 5 min');
  assert.equal(describeScheduleFields(parsed('every 2 hours')), 'Every 2 hours');
  assert.equal(describeScheduleFields(parsed('weekdays at 9am')), 'Weekdays at 09:00');
  assert.equal(describeScheduleFields(parsed('every monday at 9am')), 'Mondays at 09:00');
});

// ── the "next run" column ───────────────────────────────────────────────────

test('a next run in the future reads as a countdown', () => {
  const soon = new Date(Date.now() + 2 * 3600_000).toISOString();
  const label = nextRunLabel(soon);
  assert.equal(label.overdue, false);
  assert.match(label.text, /^in /);
});

test('a next run that has already passed is not reported as history', () => {
  // Seen live: a task whose fire time passed while the machine slept rendered
  // "1h ago" under a column headed "Next run", which is what the column
  // beside it means.
  const past = new Date(Date.now() - 90 * 60_000).toISOString();
  assert.deepEqual(nextRunLabel(past), { text: 'Due now', overdue: true });
});

test('the fire instant itself is now, not a miss', () => {
  // A run in flight has a next_run_at a few seconds behind the clock.
  const now = Date.parse('2026-10-27T12:00:00Z');
  assert.equal(nextRunLabel(new Date(now - 5_000).toISOString(), now).overdue, false);
  assert.equal(nextRunLabel(new Date(now + 5_000).toISOString(), now).overdue, false);
});

test('no next run, or an unreadable one, is a dash rather than a guess', () => {
  assert.deepEqual(nextRunLabel(null), { text: '—', overdue: false });
  assert.deepEqual(nextRunLabel('not-a-date'), { text: '—', overdue: false });
});

// ── how a schedule reads on a card ──────────────────────────────────────────

function cron(expression: string): string {
  return scheduleSummary({
    schedule_type: 'cron',
    cron_expression: expression,
    interval_seconds: null,
    execute_at: null,
    timezone: null,
  } as ScheduledTask);
}

test('the cron shapes the catalogue uses read as English', () => {
  // A card is the only place a raw cron would be seen, so every expression a
  // template ships with has to describe itself.
  assert.equal(cron('30 9 * * 1-5'), 'Weekdays at 09:30');
  assert.equal(cron('0 2 * * *'), 'Daily at 02:00');
  assert.equal(cron('0 16 * * 5'), 'Fridays at 16:00');
  assert.equal(cron('0 10-18/2 * * 1-5'), 'Every 2 hours, 10:00–18:00 on weekdays');
  assert.equal(cron('0 10 1 * *'), 'Monthly on the 1st at 10:00');
});

test('an hour step of one is hourly, and ordinals are not 1th', () => {
  assert.equal(cron('0 9-17/1 * * *'), 'Hourly, 09:00–17:00');
  assert.equal(cron('0 8 2 * *'), 'Monthly on the 2nd at 08:00');
  assert.equal(cron('0 8 3 * *'), 'Monthly on the 3rd at 08:00');
  assert.equal(cron('0 8 11 * *'), 'Monthly on the 11th at 08:00');
  assert.equal(cron('0 8 21 * *'), 'Monthly on the 21st at 08:00');
});

test('a shape we cannot describe is shown rather than guessed at', () => {
  // Describing a schedule wrongly is worse than showing the expression.
  assert.equal(cron('*/7 * * * *'), '*/7 * * * *');
  assert.equal(cron('0 0 1 1 *'), '0 0 1 1 *');
});

// ── review findings ─────────────────────────────────────────────────────

test('a prototype key is not a schedule', () => {
  // These tables are plain object literals, so `in` also answers for
  // everything on Object.prototype: "constructor" used to pass the check and
  // hand the scheduler String(Object) as a cron expression.
  for (const word of ['constructor', 'valueOf', '__proto__', 'hasOwnProperty']) {
    const parsed = parseCustomSchedule(word);
    assert.equal(parsed.ok, false, `"${word}" was accepted as a schedule`);
    const everyAt = parseCustomSchedule(`every ${word} at 9am`);
    assert.equal(everyAt.ok, false, `"every ${word} at 9am" was accepted`);
  }
});

test('the real words still parse', () => {
  const daily = parseCustomSchedule('every day at 9am');
  assert.equal(daily.ok && daily.fields.cron_expression, '0 9 * * *');
  const mon = parseCustomSchedule('every monday at 09:30');
  assert.equal(mon.ok && mon.fields.cron_expression, '30 9 * * 1');
  const mins = parseCustomSchedule('every 5 minutes');
  assert.equal(mins.ok && mins.fields.interval_seconds, 300);
});

test('a next run that has passed never reads as past tense', () => {
  const now = Date.parse('2026-10-22T12:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();

  // Just gone: the trigger is re-arming, so due but not flagged a miss.
  assert.deepEqual(nextRunLabel(ago(20_000), now), { text: 'Due now', overdue: false });
  // Properly overdue.
  assert.deepEqual(nextRunLabel(ago(10 * 60_000), now), { text: 'Due now', overdue: true });
  // Still ahead: relative, and computed against the clock it was handed.
  assert.deepEqual(
    nextRunLabel(new Date(now + 30 * 60_000).toISOString(), now),
    { text: 'in 30 min', overdue: false },
  );
});
