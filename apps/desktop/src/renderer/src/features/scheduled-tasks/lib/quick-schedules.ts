/**
 * The handful of schedules worth offering without opening the form.
 *
 * The full form asks six questions. Most of the time the answer to all six is
 * "tonight" or "every morning", and making someone walk the form to say that
 * is why scheduling a chat feels heavier than it is. These are the shortcuts:
 * each one is a complete schedule, so picking it creates the task.
 *
 * Every option here must map onto a schedule the runtime can actually hold --
 * `interval`, `cron`, `one_time` or `manual`. There is deliberately no "when
 * I'm away": presence is not a trigger this scheduler has, and an option that
 * silently never fires is worse than one that is missing.
 */

import type { ScheduleFields } from './schedule';

/** Late enough to be "tonight" rather than "this evening". */
export const TONIGHT_HOUR = 22;
/** Early enough that the answer is waiting before the day starts. */
export const MORNING_HOUR = 8;
export const MORNING_MINUTE = 30;

export type QuickScheduleId = 'tonight' | 'morning' | 'every_night' | 'every_weekday';

export interface QuickSchedule {
  id: QuickScheduleId;
  /** What the row says. */
  label: string;
  /** The concrete time, shown trailing so the label can stay plain English. */
  hint: string;
  fields: ScheduleFields;
}

function hhmm(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * The next time today's clock shows `hour:minute`; tomorrow once it has
 * passed. "Tonight" chosen at 23:30 means tomorrow night, not a run that
 * fires in the past and is immediately overdue.
 */
export function nextOccurrence(hour: number, minute: number, now = new Date()): Date {
  const at = new Date(now);
  at.setHours(hour, minute, 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at;
}

export function quickSchedules(now = new Date()): QuickSchedule[] {
  const tonight = nextOccurrence(TONIGHT_HOUR, 0, now);
  // The next 08:30, not tomorrow's. Chosen at 06:00, "before my day starts"
  // means in two hours; unconditionally adding a day made it twenty-six, and
  // the hint carried no day to say so.
  const morning = nextOccurrence(MORNING_HOUR, MORNING_MINUTE, now);
  // Already past the hour, so the choice lands tomorrow: say so rather than
  // showing a time that reads as a few minutes away.
  const tonightIsTomorrow = tonight.getDate() !== now.getDate();
  const morningIsTomorrow = morning.getDate() !== now.getDate();
  return [
    {
      id: 'tonight',
      label: tonightIsTomorrow ? 'Tomorrow night' : 'Tonight',
      hint: `at ${hhmm(TONIGHT_HOUR, 0)}`,
      fields: { schedule_type: 'one_time', execute_at: tonight.toISOString() },
    },
    {
      id: 'morning',
      label: morningIsTomorrow ? 'Before tomorrow starts' : 'Before my day starts',
      hint: `by ${hhmm(MORNING_HOUR, MORNING_MINUTE)}`,
      fields: { schedule_type: 'one_time', execute_at: morning.toISOString() },
    },
    {
      id: 'every_night',
      label: 'Every night',
      hint: hhmm(TONIGHT_HOUR, 0),
      fields: { schedule_type: 'cron', cron_expression: `0 ${TONIGHT_HOUR} * * *` },
    },
    {
      id: 'every_weekday',
      label: 'Every weekday morning',
      hint: hhmm(MORNING_HOUR, MORNING_MINUTE),
      fields: {
        schedule_type: 'cron',
        cron_expression: `${MORNING_MINUTE} ${MORNING_HOUR} * * 1-5`,
      },
    },
  ];
}
