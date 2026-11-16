// Schedule formatting + preset helpers shared by the list, detail, and form.

import type { ScheduledTask, CreateTaskBody } from '../types';

const WEEKDAY_LABELS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

/** The schedule half of a create/update body. */
export type ScheduleFields = Pick<
  CreateTaskBody,
  'schedule_type' | 'interval_seconds' | 'cron_expression' | 'execute_at'
>;

/** Just the fields a summary reads — so unsaved form state can be described
 *  with the same code as a persisted task. */
type ScheduleShape = Pick<
  ScheduledTask,
  'schedule_type' | 'interval_seconds' | 'cron_expression' | 'execute_at'
>;

/** Human summary of a task's schedule ("Every 6 hours", "Weekdays at 09:00"). */
/**
 * A run's moment, as the create form's preview already writes it.
 *
 * `toLocaleString()` spelt a one-time run "10/23/2026, 2:50:00 PM" -- seconds
 * nobody set, a year that is almost always this one, and a shape that matches
 * nothing else on the page.
 */
export function runTimeLabel(at: string): string {
  return new Date(at).toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * The next few runs as one line, for a form that has no room for a list.
 *
 * Most schedules fire at the same clock time every day -- daily, weekdays,
 * weekly -- so the time is said once at the end rather than repeated on each
 * date. An hourly schedule is the opposite: its runs share a day, so the day
 * is said once and the times listed. Anything else gets each run in full.
 * `locale` and `timeZone` exist for tests; the form passes neither.
 */
export function upcomingRunsLine(
  runs: string[],
  { locale, timeZone }: { locale?: string; timeZone?: string } = {},
): string {
  if (runs.length === 0) return '';
  const dates = runs.map((at) => new Date(at));
  const time = (d: Date) =>
    d.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit', timeZone });
  const day = (d: Date) =>
    d.toLocaleDateString(locale, { weekday: 'short', month: 'short', day: 'numeric', timeZone });
  const sameDay = dates.every((d) => day(d) === day(dates[0]));
  const sameTime = dates.every((d) => time(d) === time(dates[0]));
  // A middle dot between runs: dates carry their own commas ("Fri, Oct 23"),
  // so a comma between them too makes the list hard to split by eye.
  if (dates.length > 1 && sameDay) return `${day(dates[0])}, ${dates.map(time).join(' · ')}`;
  if (sameTime) return `${dates.map(day).join(' · ')} at ${time(dates[0])}`;
  return dates.map((d) => `${day(d)} ${time(d)}`).join(' · ');
}

export function scheduleSummary(task: ScheduleShape): string {
  switch (task.schedule_type) {
    case 'manual':
      return 'Manual — runs on demand';
    case 'interval': {
      const s = task.interval_seconds ?? 0;
      if (s >= 86400 && s % 86400 === 0) {
        const d = s / 86400;
        return d === 1 ? 'Every day' : `Every ${d} days`;
      }
      if (s >= 3600 && s % 3600 === 0) {
        const h = s / 3600;
        return h === 1 ? 'Every hour' : `Every ${h} hours`;
      }
      if (s >= 60) return `Every ${Math.floor(s / 60)} min`;
      return `Every ${s}s`;
    }
    case 'cron':
      return describeCron(task.cron_expression) ?? task.cron_expression ?? 'Cron';
    case 'one_time':
      return task.execute_at
        ? `Once · ${runTimeLabel(task.execute_at)}`
        : 'One-time';
    default:
      return '—';
  }
}

/** "on weekdays" / "on Mondays" / "" when it runs every day. */
function onDays(dow: string): string {
  if (dow === '*') return '';
  if (dow === '1-5') return ' on weekdays';
  return ` on ${WEEKDAY_LABELS[Number(dow)]}s`;
}

function ordinal(day: number): string {
  if (day % 100 >= 11 && day % 100 <= 13) return `${day}th`;
  return `${day}${['th', 'st', 'nd', 'rd'][day % 10] ?? 'th'}`;
}

/**
 * Friendly rendering for the cron shapes we actually produce; null otherwise,
 * and the caller falls back to printing the expression itself.
 *
 * That fallback is honest but it is the only place in the UI that shows
 * machine syntax, so any shape the catalogue uses belongs here. Anything
 * stranger still falls through rather than being described approximately: a
 * schedule described wrongly is worse than one shown raw.
 */
function describeCron(expr: string | null): string | null {
  if (!expr) return null;
  const text = expr.trim();

  // What the form itself generates: one time, every day / weekdays / a day.
  const at = text.match(/^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/);
  if (at) {
    const time = `${at[2].padStart(2, '0')}:${at[1].padStart(2, '0')}`;
    if (at[3] === '*') return `Daily at ${time}`;
    if (at[3] === '1-5') return `Weekdays at ${time}`;
    return `${WEEKDAY_LABELS[Number(at[3])]}s at ${time}`;
  }

  // An hour range with a step: "0 10-18/2 * * 1-5".
  const stepped = text.match(
    /^(\d{1,2}) (\d{1,2})-(\d{1,2})\/(\d{1,2}) \* \* (\*|1-5|[0-6])$/,
  );
  if (stepped) {
    const [, minute, from, to, step, dow] = stepped;
    const mm = minute.padStart(2, '0');
    const span = `${from.padStart(2, '0')}:${mm}–${to.padStart(2, '0')}:${mm}`;
    const every = step === '1' ? 'Hourly' : `Every ${step} hours`;
    return `${every}, ${span}${onDays(dow)}`;
  }

  // A day of the month: "0 10 1 * *".
  const monthly = text.match(/^(\d{1,2}) (\d{1,2}) (\d{1,2}) \* \*$/);
  if (monthly) {
    const time = `${monthly[2].padStart(2, '0')}:${monthly[1].padStart(2, '0')}`;
    return `Monthly on the ${ordinal(Number(monthly[3]))} at ${time}`;
  }

  return null;
}

export function relTime(iso: string | null, now: number = Date.now()): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '—';
  const diff = now - t;
  if (diff < 0) {
    const s = Math.floor(-diff / 1000);
    if (s < 60) return 'in a few seconds';
    const m = Math.floor(s / 60);
    if (m < 60) return `in ${m} min`;
    const h = Math.floor(m / 60);
    if (h < 24) return `in ${h}h`;
    return `in ${Math.floor(h / 24)}d`;
  }
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// ─── Custom schedules: cron or plain English ─────────────────────────────────

/** The runtime rejects anything shorter (schemas/scheduler.py, ge=60). */
const MIN_INTERVAL_SECONDS = 60;

const UNIT_SECONDS: Record<string, number> = {
  second: 1, sec: 1, secs: 1, seconds: 1,
  minute: 60, minutes: 60, min: 60, mins: 60,
  hour: 3600, hours: 3600, hr: 3600, hrs: 3600,
  day: 86400, days: 86400,
  week: 604800, weeks: 604800,
};

/** Bare period names that mean a clock time rather than a rolling interval. */
const ANCHORED_PERIODS: Record<string, string> = {
  daily: '0 0 * * *', // midnight
  day: '0 0 * * *',
  weekly: '0 0 * * 1', // Monday midnight
  week: '0 0 * * 1',
};

// Looked up with Object.hasOwn, never `in`: these are plain object literals,
// so `in` also answers for everything on Object.prototype. Typing
// "constructor" used to pass the check and hand the scheduler
// `String(Object)` as a cron expression, which the runtime then rejected with
// a 422 about field counts instead of the parse error this module exists to
// give.
const WEEKDAY_NUMBERS: Record<string, number> = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
};

/** "9am", "9:30 pm", "17:00" → 24h parts, or null when unparseable. */
function parseClock(text: string): { hour: number; minute: number } | null {
  const m = text.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const suffix = m[3]?.toLowerCase();
  if (suffix === 'pm' && hour < 12) hour += 12;
  if (suffix === 'am' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

const ok = (fields: ScheduleFields) => ({ ok: true as const, fields });
const fail = (error: string) => ({ ok: false as const, error });

/** A numeric/wildcard field, or day/month names like "mon-fri". */
const CRON_FIELD = /^(?:[0-9*/,-]+|[a-z]{3}(?:[,-][a-z]{3})*)$/i;

/** Five fields that actually look like cron — not merely five words, which
 *  would send an English sentence to the scheduler to fail there. */
function looksLikeCron(text: string): boolean {
  const fields = text.split(/\s+/);
  return fields.length === 5 && fields.every((field) => CRON_FIELD.test(field));
}

/**
 * Parse the Custom field, which accepts either a 5-field cron expression or
 * plain English ("every 5 minutes", "weekdays at 9am"). Cron alone was too
 * strict — the natural thing to type is the English, and typing it got you a
 * raw "Wrong number of fields" error from the scheduler.
 */
export function parseCustomSchedule(
  raw: string,
): { ok: true; fields: ScheduleFields } | { ok: false; error: string } {
  const text = raw.trim();
  if (!text) {
    return fail('Enter a schedule — cron, or plain English like “every 5 minutes”.');
  }

  // A full cron expression passes straight through to the scheduler.
  if (looksLikeCron(text)) {
    return ok({ schedule_type: 'cron', cron_expression: text });
  }

  const lower = text.toLowerCase().replace(/\s+/g, ' ').replace(/\.$/, '');

  const everyInterval = (seconds: number, plural: string) => {
    if (seconds < MIN_INTERVAL_SECONDS) {
      return fail(`The shortest supported interval is 1 minute — “${plural}” is too frequent.`);
    }
    return ok({ schedule_type: 'interval', interval_seconds: seconds });
  };

  // "every day at 9am" / "daily at 09:00"
  let m = lower.match(/^(?:every day|daily|each day) at (.+)$/);
  if (m) {
    const clock = parseClock(m[1]);
    if (!clock) return fail(`Could not read the time “${m[1]}” — try “9am” or “09:00”.`);
    return ok({ schedule_type: 'cron', cron_expression: `${clock.minute} ${clock.hour} * * *` });
  }

  // "weekdays at 9am" / "every weekday at 09:00"
  m = lower.match(/^(?:every |each )?weekdays? at (.+)$/);
  if (m) {
    const clock = parseClock(m[1]);
    if (!clock) return fail(`Could not read the time “${m[1]}” — try “9am” or “09:00”.`);
    return ok({ schedule_type: 'cron', cron_expression: `${clock.minute} ${clock.hour} * * 1-5` });
  }

  // "every monday at 9am" / "mondays at 09:00"
  m = lower.match(/^(?:every |each )?([a-z]+?)s? at (.+)$/);
  if (m && Object.hasOwn(WEEKDAY_NUMBERS, m[1])) {
    const clock = parseClock(m[2]);
    if (!clock) return fail(`Could not read the time “${m[2]}” — try “9am” or “09:00”.`);
    return ok({
      schedule_type: 'cron',
      cron_expression: `${clock.minute} ${clock.hour} * * ${WEEKDAY_NUMBERS[m[1]]}`,
    });
  }

  // "every 5 minutes" / "every hour" / "hourly" / "daily"
  m = lower.match(/^(?:every |each )?(\d+)? ?([a-z]+)$/);
  if (m) {
    const word = m[2];
    const count = m[1] ? Number(m[1]) : null;

    // A bare period name anchors to the clock, like the preset of the same
    // name — "daily" is midnight, not 24h from whenever you saved it. An
    // explicit count ("every 2 days") stays a rolling interval from now.
    if (count === null && Object.hasOwn(ANCHORED_PERIODS, word)) {
      return ok({ schedule_type: 'cron', cron_expression: ANCHORED_PERIODS[word] });
    }
    // "hourly" has no meaningful clock anchor and matches the Hourly preset.
    if (count === null && (word === 'hourly' || word === 'hour')) {
      return everyInterval(3600, 'hourly');
    }
    if (Object.hasOwn(UNIT_SECONDS, word)) {
      if (count !== null && count < 1) return fail('Use a count of at least 1.');
      return everyInterval((count ?? 1) * UNIT_SECONDS[word], `every ${count ?? 1} ${word}`);
    }
  }

  return fail(
    'Could not read that schedule. Try “every 5 minutes”, “every day at 9am”, “weekdays at 09:00”, or a cron expression like “0 9 * * 1-5”.',
  );
}

/** Summary for parsed-but-unsaved schedule fields (the Custom field preview). */
export function describeScheduleFields(fields: ScheduleFields): string {
  return scheduleSummary({
    schedule_type: fields.schedule_type ?? 'manual',
    interval_seconds: fields.interval_seconds ?? null,
    cron_expression: fields.cron_expression ?? null,
    execute_at: fields.execute_at ?? null,
  });
}

/** Inverse of the interval parser, so an interval task round-trips into the
 *  Custom field as editable text rather than coming back empty. */
function intervalPhrase(seconds: number): string {
  for (const [unit, size] of [
    ['week', 604800],
    ['day', 86400],
    ['hour', 3600],
    ['minute', 60],
  ] as const) {
    if (seconds >= size && seconds % size === 0) {
      const n = seconds / size;
      return n === 1 ? `every ${unit}` : `every ${n} ${unit}s`;
    }
  }
  return `every ${seconds} seconds`;
}

// ─── Presets (routines-style) ────────────────────────────────────────────────

export type SchedulePreset =
  | 'manual'
  | 'hourly'
  | 'daily'
  | 'weekdays'
  | 'weekly'
  | 'once'
  | 'custom_cron';

/** Segmented-control order and labels (compact by design — the row below the
 *  control carries the time/day detail for the presets that need it). */
export const PRESET_LABELS: Record<SchedulePreset, string> = {
  manual: 'Manual',
  hourly: 'Hourly',
  daily: 'Daily',
  weekdays: 'Weekdays',
  weekly: 'Weekly',
  once: 'Once',
  custom_cron: 'Custom',
};

export const PRESET_ORDER: SchedulePreset[] = [
  'manual',
  'hourly',
  'daily',
  'weekdays',
  'weekly',
  'once',
  'custom_cron',
];

/** One-line explanation shown under the control. */
export const PRESET_HINTS: Record<SchedulePreset, string> = {
  manual: 'Runs only when you trigger it.',
  hourly: 'Runs once an hour.',
  daily: 'Runs every day at the time you pick.',
  weekdays: 'Runs Monday to Friday at the time you pick.',
  weekly: 'Runs once a week on the day and time you pick.',
  once: 'Runs a single time, then stops.',
  custom_cron:
    'Plain English (“every 5 minutes”, “daily at 9am”) or cron (0 9 * * 1-5). “Daily” on its own means midnight.',
};

/** Now, rounded up to the next 5 minutes — so a one-time default is not
 *  already in the past by the time the form is submitted. */
function roundedNow(): Date {
  const d = new Date();
  d.setSeconds(0, 0);
  // Always advance (1–5 minutes). Rounding to the *nearest* boundary would
  // leave the value seconds in the past whenever the minute is already a
  // multiple of five, since the seconds have just been zeroed.
  d.setMinutes(d.getMinutes() + 5 - (d.getMinutes() % 5));
  return d;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "HH:MM" for the time input — opens showing the current time. */
export function currentTimeValue(): string {
  const d = roundedNow();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "YYYY-MM-DDTHH:MM" in *local* wall time — the only shape a datetime-local
 *  input accepts, and the shape it is read back as on submit. */
function dateTimeLocalValue(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "YYYY-MM-DDTHH:MM" for the datetime-local input. */
export function currentDateTimeValue(): string {
  return dateTimeLocalValue(roundedNow());
}

/** A stored one-time instant, as the local wall time the form must show.
 *
 *  `execute_at` is an absolute UTC instant, so its ISO text carries UTC
 *  digits. Slicing those into a datetime-local input — which the browser
 *  reads back as *local* time — moved the schedule by the UTC offset on
 *  every edit: a task set for 09:00 came back as 09:00 local and was saved
 *  as a different instant, silently, each time it was opened and saved.
 */
function executeAtInputValue(executeAt: string | null | undefined): string {
  if (!executeAt) return '';
  const at = new Date(executeAt);
  return Number.isNaN(at.getTime()) ? '' : dateTimeLocalValue(at);
}

export interface PresetInput {
  preset: SchedulePreset;
  /** "HH:MM" for daily / weekdays / weekly. */
  time: string;
  /** 0 (Sunday) – 6 (Saturday) for weekly. */
  weekday: number;
  /** Free text for the Custom preset: cron or plain English. */
  customSchedule: string;
  /** datetime-local value for once. */
  executeAt: string;
}

/** Best-effort mapping of an existing task's schedule back to form state. */
export function presetInputFromTask(task: ScheduledTask): PresetInput {
  const base: PresetInput = {
    preset: 'custom_cron',
    time: '09:00',
    weekday: 1,
    customSchedule: task.cron_expression ?? '',
    executeAt: '',
  };
  if (task.schedule_type === 'manual') return { ...base, preset: 'manual' };
  if (task.schedule_type === 'interval') {
    if (task.interval_seconds === 3600) return { ...base, preset: 'hourly' };
    // Custom now accepts plain English, so an interval round-trips as text
    // the user can edit rather than coming back blank.
    return {
      ...base,
      preset: 'custom_cron',
      customSchedule: intervalPhrase(task.interval_seconds ?? 0),
    };
  }
  if (task.schedule_type === 'one_time') {
    return { ...base, preset: 'once', executeAt: executeAtInputValue(task.execute_at) };
  }
  const m = (task.cron_expression ?? '').trim().match(/^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6])$/);
  if (m) {
    const time = `${m[2].padStart(2, '0')}:${m[1].padStart(2, '0')}`;
    if (m[3] === '*') return { ...base, preset: 'daily', time };
    if (m[3] === '1-5') return { ...base, preset: 'weekdays', time };
    return { ...base, preset: 'weekly', time, weekday: Number(m[3]) };
  }
  return base;
}

/** Schedule fields for the create/update body, or an error message. */
export function presetToSchedule(
  input: PresetInput,
): { ok: true; fields: ScheduleFields } | { ok: false; error: string } {
  const timeMatch = input.time.match(/^(\d{1,2}):(\d{2})$/);
  const cronTime = () => `${Number(timeMatch![2])} ${Number(timeMatch![1])}`;
  switch (input.preset) {
    case 'manual':
      return { ok: true, fields: { schedule_type: 'manual' } };
    case 'hourly':
      return { ok: true, fields: { schedule_type: 'interval', interval_seconds: 3600 } };
    case 'daily':
      if (!timeMatch) return { ok: false, error: 'Pick a time of day.' };
      return { ok: true, fields: { schedule_type: 'cron', cron_expression: `${cronTime()} * * *` } };
    case 'weekdays':
      if (!timeMatch) return { ok: false, error: 'Pick a time of day.' };
      return { ok: true, fields: { schedule_type: 'cron', cron_expression: `${cronTime()} * * 1-5` } };
    case 'weekly':
      if (!timeMatch) return { ok: false, error: 'Pick a time of day.' };
      return { ok: true, fields: { schedule_type: 'cron', cron_expression: `${cronTime()} * * ${input.weekday}` } };
    case 'custom_cron':
      return parseCustomSchedule(input.customSchedule);
    case 'once':
      if (!input.executeAt) return { ok: false, error: 'Pick a date and time.' };
      return { ok: true, fields: { schedule_type: 'one_time', execute_at: new Date(input.executeAt).toISOString() } };
  }
}

/**
 * What to show in a "next run" column.
 *
 * A next run that has already passed is not "1h ago" — that is what the column
 * beside it means. It happens for real: the scheduler stores the next fire,
 * and if the machine slept through it, or the run is in flight right now, the
 * stored instant is in the past until the trigger re-arms. Saying so is more
 * honest than reporting a future as history.
 */
export function nextRunLabel(
  nextRunAt: string | null,
  now: number = Date.now(),
): { text: string; overdue: boolean } {
  if (!nextRunAt) return { text: '—', overdue: false };
  const at = Date.parse(nextRunAt);
  if (!Number.isFinite(at)) return { text: '—', overdue: false };
  // Past is "Due now", never "20s ago" -- past tense in a next-run column is
  // the thing this function exists to avoid, and the minute of grace below
  // only ever delayed it rather than preventing it. The grace still decides
  // whether the row is *flagged* overdue: a fire a few seconds old is the
  // trigger re-arming, not a miss.
  if (at <= now - 60_000) return { text: 'Due now', overdue: true };
  if (at <= now) return { text: 'Due now', overdue: false };
  return { text: relTime(nextRunAt, now), overdue: false };
}
