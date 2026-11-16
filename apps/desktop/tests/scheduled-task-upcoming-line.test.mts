import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { upcomingRunsLine } from '../src/renderer/src/features/scheduled-tasks/lib/schedule.js';

// Pinned so the expected strings do not depend on the machine running them.
const fmt = { locale: 'en-US', timeZone: 'UTC' };

test('a daily schedule says its time once, after the dates', () => {
  assert.equal(
    upcomingRunsLine(
      ['2026-10-23T16:45:00Z', '2026-10-24T16:45:00Z', '2026-10-25T16:45:00Z'],
      fmt,
    ),
    'Fri, Oct 23 · Sat, Oct 24 · Sun, Oct 25 at 4:45 PM',
  );
});

test('a weekly schedule keeps its dates, since the weekday alone repeats', () => {
  assert.equal(
    upcomingRunsLine(
      ['2026-10-23T09:00:00Z', '2026-10-30T09:00:00Z', '2026-11-06T09:00:00Z'],
      fmt,
    ),
    'Fri, Oct 23 · Fri, Oct 30 · Fri, Nov 6 at 9:00 AM',
  );
});

test('an hourly schedule says its day once and lists the times', () => {
  assert.equal(
    upcomingRunsLine(
      ['2026-10-23T13:00:00Z', '2026-10-23T14:00:00Z', '2026-10-23T15:00:00Z'],
      fmt,
    ),
    'Fri, Oct 23, 1:00 PM · 2:00 PM · 3:00 PM',
  );
});

test('runs that share neither a day nor a time are each given in full', () => {
  assert.equal(
    upcomingRunsLine(['2026-10-23T09:00:00Z', '2026-10-24T17:30:00Z'], fmt),
    'Fri, Oct 23 9:00 AM · Sat, Oct 24 5:30 PM',
  );
});

test('a single run reads as a date and a time', () => {
  // One run is trivially "the same time", so it takes the date-then-time form
  // rather than the hourly one, which would read as a list of one.
  assert.equal(upcomingRunsLine(['2026-10-23T16:45:00Z'], fmt), 'Fri, Oct 23 at 4:45 PM');
});

test('no runs is an empty string, not a dangling label', () => {
  assert.equal(upcomingRunsLine([], fmt), '');
});
