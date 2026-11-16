import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TEMPLATE_GROUPS,
  TEMPLATES,
  FEATURED_TEMPLATE_IDS,
  templateDraft,
  findTemplate,
  searchTemplates,
} from '../src/renderer/src/features/scheduled-tasks/lib/templates.ts';
import {
  parseCustomSchedule,
  presetInputFromTask,
} from '../src/renderer/src/features/scheduled-tasks/lib/schedule.ts';
import {
  DEFAULT_NOTIFY_DESKTOP,
  DEFAULT_TASK_DELIVERY,
  DEFAULT_TASK_POSTURE,
  postureOf,
  type ScheduledTask,
} from '../src/renderer/src/features/scheduled-tasks/types.ts';

test('template ids are unique and every featured id exists', () => {
  const ids = TEMPLATES.map((b) => b.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of FEATURED_TEMPLATE_IDS) {
    assert.ok(findTemplate(id), `featured template missing: ${id}`);
  }
});

test('every template sits in a group the dialog renders', () => {
  const groups = new Set(TEMPLATE_GROUPS.map((g) => g.id));
  for (const b of TEMPLATES) assert.ok(groups.has(b.group), `${b.id} has no group`);
});

test('every template schedule is one the form accepts as cron', () => {
  // A cron the form rejected would open the form already showing an error.
  for (const b of TEMPLATES) {
    const parsed = parseCustomSchedule(b.cron);
    assert.ok(parsed.ok, `${b.id}: ${b.cron}`);
    assert.equal(parsed.ok && parsed.fields.schedule_type, 'cron');
  }
});

test('simple schedules open on the matching preset, not the custom field', () => {
  const preset = (id: string) =>
    presetInputFromTask(templateDraft(findTemplate(id)!) as ScheduledTask);
  assert.deepEqual(
    [preset('mr-review-queue').preset, preset('mr-review-queue').time],
    ['weekdays', '09:30'],
  );
  assert.equal(preset('mr-stale-nudge').preset, 'weekly');
  assert.equal(preset('dependency-audit').preset, 'daily');
  // Every two hours in working hours has no preset; it stays editable text.
  assert.equal(preset('mr-pipeline-triage').preset, 'custom_cron');
});

test('the draft carries what the form seeds from', () => {
  const b = findTemplate('mr-keep-up-to-date')!;
  const draft = templateDraft(b);
  assert.equal(draft.title, b.title);
  assert.equal(draft.prompt, b.prompt);
  assert.equal(draft.cron_expression, b.cron);
  // A draft is never a saved task.
  assert.equal(draft.id, undefined);
  assert.equal(draft.workspace_id, undefined);
});

test('a template task starts on the same defaults as a blank New task', () => {
  // Both go through the same form and the same create call. A template fills
  // in the work only; approvals, delivery and notifications are left for the
  // form to default, exactly as it does for a task started from scratch.
  for (const b of TEMPLATES) {
    const draft = templateDraft(b);
    assert.deepEqual(
      Object.keys(draft).sort(),
      ['cron_expression', 'prompt', 'schedule_type', 'title'],
      `${b.id} carries a setting a blank task would not`,
    );
    assert.equal(postureOf(draft), DEFAULT_TASK_POSTURE, b.id);
    assert.equal(draft.delivery ?? DEFAULT_TASK_DELIVERY, DEFAULT_TASK_DELIVERY, b.id);
    assert.equal(draft.notify_desktop ?? DEFAULT_NOTIFY_DESKTOP, DEFAULT_NOTIFY_DESKTOP, b.id);
  }
});

test('the branch-updating template is guarded against destructive git', () => {
  const prompt = findTemplate('mr-keep-up-to-date')!.prompt;
  assert.match(prompt, /Never force-push/);
  assert.match(prompt, /working tree is clean/);
  assert.match(prompt, /abort/);
});

test('the review template drafts and never posts', () => {
  // Comments would go out under the user's name, so the instructions say to
  // draft them; the user posts the ones they agree with.
  const b = findTemplate('mr-first-pass-review')!;
  assert.match(b.prompt, /Do not post/);
});

test('search matches title, summary and sources, case-insensitively', () => {
  assert.equal(searchTemplates('').length, TEMPLATES.length);
  assert.deepEqual(
    searchTemplates('HARNESS').map((b) => b.id),
    ['mr-pipeline-triage', 'overnight-alerts'],
  );
  assert.ok(searchTemplates('stand-up').some((b) => b.id === 'standup-prep'));
  assert.equal(searchTemplates('no such thing').length, 0);
});
