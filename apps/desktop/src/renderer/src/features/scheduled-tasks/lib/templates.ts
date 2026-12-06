// Templates: ready-made scheduled tasks built on what Cairnly already connects
// to (MR Hub, GitLab, Harness). A template only prefills the New task form -- nothing is
// scheduled until the user saves it, so every value here is a suggestion the
// form lets them change. A template fills in the work (title, instructions,
// a suggested schedule) and nothing else: approvals, delivery and
// notifications come from the same defaults as a blank New task, through the
// same form and the same create call.
//
// Kept free of React so the catalogue can be tested under plain node.

import type { ScheduledTask } from '../types';

export type TemplateGroup =
  | 'reports'
  | 'meetings'
  | 'code-review'
  | 'workspace';

/** A connection a template cannot do its job without. The dialog checks the
 *  ones it can (GitLab, Harness) and says so before the user commits. */
export type TemplateRequirement = 'gitlab' | 'harness' | 'repo';

export interface Template {
  id: string;
  group: TemplateGroup;
  title: string;
  /** One line for the list and the empty state. */
  summary: string;
  /** What the run reads, in the words the user knows the sources by. */
  readsFrom: string[];
  requires: TemplateRequirement[];
  cron: string;
  prompt: string;
}

export const TEMPLATE_GROUPS: Array<{ id: TemplateGroup; label: string }> = [
  { id: 'reports', label: 'Reports' },
  { id: 'meetings', label: 'Meetings' },
  { id: 'code-review', label: 'Code review' },
  { id: 'workspace', label: 'Project' },
];

/**
 * Two wordings per requirement, because one cannot serve both sentences.
 * These used to be phrased as the satisfied state ("GitLab connected"), which
 * read correctly in a "Needs:" row and became "Not connected: GitLab
 * connected" the moment anything put a prefix in front of it.
 */

/** Completes "Needs …". */
export const REQUIREMENT_NEEDS: Record<TemplateRequirement, string> = {
  gitlab: 'GitLab',
  harness: 'a Harness token',
  repo: 'a project with the repo',
};

/**
 * What to do about it, for when we have checked and it is not there.
 *
 * Not the bare state it replaced -- "GitLab not connected" names a fact and
 * leaves the reader to work out both where to go and whether it matters. The
 * card has room for one line, so the line says the thing worth knowing.
 */
export const REQUIREMENT_FIX: Record<TemplateRequirement, string> = {
  gitlab: 'Connect GitLab in Settings',
  harness: 'Add a Harness token in Settings',
  repo: 'Pick a project with the repo',
};

/**
 * Why the check says what it does, for the row's tooltip.
 *
 * These are read as "you cannot run this", which is too strong. What is
 * checked is Cairnly's own integration, because that is all that can be checked
 * from here -- a run that reaches GitLab through the user's `glab` CLI, or a
 * skill, needs none of it. Said out loud, because the alternative is someone
 * connecting an integration they did not need.
 */
export const REQUIREMENT_WHY: Record<TemplateRequirement, string> = {
  gitlab:
    'These templates ask for MR Hub, which uses the GitLab connection saved in '
    + 'Settings. A run that reaches GitLab another way -- your own glab CLI, or a '
    + 'skill -- does not need it.',
  harness:
    'Pipeline data comes from Harness, which uses the token saved in Settings.',
  repo: 'The run needs a project on this computer that has the repo checked out.',
};

export const TEMPLATES: Template[] = [
  {
    id: 'mr-review-queue',
    group: 'code-review',
    title: 'MR review queue',
    summary: 'Merge requests waiting on your review, oldest first.',
    readsFrom: ['MR Hub'],
    requires: ['gitlab'],
    cron: '30 9 * * 1-5',
    prompt:
      'Using MR Hub, list the open merge requests where I am a reviewer or ' +
      'assignee and have not approved yet. For each one give the title, ' +
      'author, age, pipeline status, and the number of unresolved threads. ' +
      'Put anything with a failed pipeline or older than three days first. ' +
      'If nothing is waiting on me, say so in one line.',
  },
  {
    id: 'mr-first-pass-review',
    group: 'code-review',
    title: 'First-pass code review',
    summary: 'Drafts review comments on MRs assigned to you. Posts nothing.',
    readsFrom: ['MR Hub changes', 'MR discussions'],
    requires: ['gitlab'],
    cron: '0 10 * * 1-5',
    prompt:
      'For each open merge request where I am a reviewer and there are commits ' +
      'I have not reviewed yet, read the changes and the existing discussions ' +
      'with MR Hub. Draft review comments: correctness bugs first, then risky ' +
      'or untested changes, then style only where it matters. Skip anything an ' +
      'existing thread already raises. Do not post, approve, or reply to ' +
      'anything. Give me the drafts grouped by merge request, each with its ' +
      'file and line, so I can post the ones I agree with.',
  },
  {
    id: 'mr-pipeline-triage',
    group: 'code-review',
    title: 'Failed pipeline triage',
    summary: 'Reads CI logs when your MR pipelines fail and names the cause.',
    readsFrom: ['MR Hub', 'Harness CI logs'],
    requires: ['gitlab', 'harness'],
    cron: '0 10-18/2 * * 1-5',
    prompt:
      'Check my open merge requests for pipelines that failed in the last two ' +
      'hours. For each failure, fetch the pipeline logs with MR Hub, name the ' +
      'failing stage and job, quote the few log lines that show the cause, and ' +
      'say whether it looks caused by the change, a flaky test, or ' +
      'infrastructure. If there are no new failures, reply only: No new ' +
      'pipeline failures.',
  },
  {
    id: 'mr-keep-up-to-date',
    group: 'code-review',
    title: 'Keep MRs up to date',
    // "Rebase" is what people call this, so the search has to match it --
    // even though the prompt deliberately merges instead, and says why.
    summary: 'Rebases your MRs onto their target branch. Merges, so review threads survive.',
    readsFrom: ['MR Hub', 'This project’s git repo'],
    requires: ['gitlab', 'repo'],
    cron: '0 8 * * 1-5',
    prompt:
      'In this project’s git repository, find my open merge requests whose ' +
      'source branch is behind its target branch.\n\n' +
      'Before changing anything, check that the working tree is clean. If ' +
      'there are uncommitted changes, stop and tell me instead.\n\n' +
      'For each merge request that is behind: fetch, check out the source ' +
      'branch, and merge the target branch into it. Merge rather than rebase, ' +
      'so review threads stay attached, unless the project requires rebases. ' +
      'If the merge has conflicts, abort it and list the conflicting files ' +
      'instead of resolving them. If it is clean, push the branch. Never ' +
      'force-push.\n\n' +
      'Return to the branch I was on. Finish with one line per merge request: ' +
      'how far behind it was and the result (updated, conflicts, or skipped).',
  },
  {
    // Stale MR nudge covers threads on MRs nobody has touched for days. This
    // is the daily version: a comment from this morning on an active MR is
    // the one most likely to be holding somebody up.
    id: 'mr-comments',
    group: 'code-review',
    title: 'Comments waiting on your reply',
    summary: 'Unresolved threads on your MRs where someone is waiting on you.',
    readsFrom: ['MR Hub', 'MR discussions'],
    requires: ['gitlab'],
    cron: '30 9 * * 1-5',
    prompt:
      'Go through my open merge requests, the ones I authored and the ones I ' +
      'am reviewing. Find unresolved discussion threads where the last ' +
      'comment is from someone else, so the reply is mine to write.\n\n' +
      'For each, give the merge request, the file and line if the thread is ' +
      'on the diff, who wrote the last comment and when, and quote enough of ' +
      'it that I can tell what is being asked. Put the oldest first, and ' +
      'separate the ones that block a merge from the ones that do not.\n\n' +
      'Do not reply to anything — this is a list of what I owe, not an ' +
      'attempt to clear it.',
  },
  {
    id: 'mr-stale-nudge',
    group: 'code-review',
    title: 'Stale MR nudge',
    summary: 'Your MRs with no activity for 5 days and threads you owe.',
    readsFrom: ['MR Hub', 'MR discussions'],
    requires: ['gitlab'],
    cron: '0 10 * * 1',
    prompt:
      'List my own open merge requests with no activity for five days or more. ' +
      'For each one, list unresolved discussion threads where the last comment ' +
      'is from someone else, and suggest the next step: reply, ping a ' +
      'reviewer, update the branch, or close it.',
  },
  {
    id: 'standup-prep',
    group: 'meetings',
    title: 'Stand-up notes',
    summary: 'Yesterday, today and blockers, from what you actually did.',
    readsFrom: ['MR Hub', 'GitLab issues'],
    requires: ['gitlab'],
    cron: '45 8 * * 1-5',
    prompt:
      'Write my stand-up notes for this morning.\n\n' +
      'Yesterday: what I actually did — merge requests opened, reviewed or ' +
      'merged, issues moved, threads I resolved. One line each, in the words ' +
      'a teammate would understand, not commit messages.\n\n' +
      'Today: what is already on me — reviews waiting, issues assigned, ' +
      'anything due.\n\n' +
      'Blockers: only things genuinely waiting on someone else, with who. If ' +
      'there are none, say none rather than inventing one.\n\n' +
      'Keep it under a minute to read aloud.',
  },
  {
    id: 'weekly-report-engineering',
    group: 'reports',
    title: 'Weekly engineering report',
    summary: 'What shipped, what slipped and what is at risk, from GitLab.',
    readsFrom: ['MR Hub', 'GitLab issues', 'GitLab milestones'],
    requires: ['gitlab'],
    cron: '0 15 * * 5',
    prompt:
      'Write this week\'s engineering report from GitLab.\n\n' +
      'Cover what merged, what is open and waiting, what moved on the ' +
      'milestone, and anything that slipped since last week. For each line ' +
      'give the merge request or issue and the person it sits with.\n\n' +
      'Separate what shipped from what is at risk, and say plainly why each ' +
      'at-risk item is at risk — a blocked review, a red pipeline, no owner. ' +
      'Count nothing twice: an MR that closes an issue is one line, not ' +
      'two.\n\n' +
      'Give me the draft to edit. Do not post it anywhere.',
  },
  {
    id: 'weekly-report-customer-issues',
    group: 'reports',
    title: 'Weekly customer-issue report',
    summary: 'What users reported this week, grouped by what is actually wrong.',
    readsFrom: ['GitLab issues'],
    requires: ['gitlab'],
    cron: '0 14 * * 5',
    prompt:
      'Report on customer-reported issues from this week.\n\n' +
      'Pull the issues raised by or on behalf of users — the GitLab issues ' +
      'labelled as reported by customers or support. PASTE THE LABEL HERE ' +
      'if you know which ones to read.\n\n' +
      'Group them by what is actually wrong rather than by who reported it, ' +
      'so three reports of one bug are one entry with three reporters. For ' +
      'each: how many people hit it, whether it is diagnosed, who owns it, ' +
      'and whether a fix is out.\n\n' +
      'Put anything still unacknowledged first — a report nobody answered is ' +
      'worse than a hard bug someone is on. Give me the draft to edit.',
  },
  {
    id: 'gitlab-todos',
    group: 'code-review',
    title: 'Your GitLab to-dos',
    summary: 'Triages the GitLab to-do list into what to do first.',
    readsFrom: ['MR Hub', 'GitLab to-dos'],
    requires: ['gitlab'],
    cron: '30 9 * * 1-5',
    prompt:
      'Go through my GitLab to-do list. Group the items by what they want ' +
      'from me — a review, a reply to a thread, a failing pipeline, a ' +
      'mention — and within each group put the oldest first. For each item ' +
      'give the project, the merge request or issue, and who is waiting. ' +
      'Say which one to do first and why.',
  },
  {
    id: 'branch-hygiene',
    group: 'workspace',
    title: 'Branch hygiene',
    summary: 'Branches that drifted behind, never merged, or were left dirty.',
    readsFrom: ['This project'],
    requires: ['repo'],
    cron: '0 9 * * 1',
    prompt:
      'Look at the branches in this project. Report the ones that are behind ' +
      'their target branch and by how much, the ones with no commits for two ' +
      'weeks, and any that were merged and could be deleted. Note whether ' +
      'the working tree is clean. Do not change anything — no checkouts, no ' +
      'merges, no deletions.',
  },
  {
    // The one template about the machine rather than the work on it. People
    // already ask Cairnly this by hand when the laptop starts dragging; it is a
    // better question asked weekly, before it gets that far.
    id: 'system-health',
    group: 'workspace',
    title: 'System health check',
    summary: 'Disk, memory and stray processes on this computer.',
    readsFrom: ['This computer'],
    requires: [],
    cron: '0 8 * * 1',
    prompt:
      'Check the health of this computer and write me a short report.\n\n' +
      'Cover free disk space and anything unusually large, memory and swap ' +
      'pressure, processes using a lot of CPU or memory for a long time, and ' +
      'anything still running that looks abandoned — a dev server or a ' +
      'runtime from a project I am no longer in.\n\n' +
      'Say what changed since the last check where you can tell. End with ' +
      'what is worth doing, most useful first, and say which of those are ' +
      'safe to do and which need a decision.\n\n' +
      'Inspect only. Do not delete anything, kill any process, or change any ' +
      'setting.',
  },
  {
    id: 'issue-triage',
    group: 'workspace',
    title: 'Triage new issues',
    summary: 'Sorts untriaged issues by what they are and what they need.',
    readsFrom: ['GitLab issues'],
    requires: ['gitlab'],
    cron: '0 10 * * 1-5',
    prompt:
      'Triage the issues nobody has triaged yet.\n\n' +
      'For each: say what kind it is (bug, request, question, duplicate), ' +
      'how bad it is for whoever filed it, and what it needs next — a ' +
      'reproduction, an owner, a decision, or closing. Point out duplicates ' +
      'and link them to the original.\n\n' +
      'Flag anything that looks urgent and has been sitting, and anything ' +
      'where the reporter asked a question and got no reply.\n\n' +
      'Propose labels and an order to work through them. Do not change, ' +
      'label, assign or close anything — give me the list and I will apply ' +
      'it.',
  },
  {
    id: 'overnight-alerts',
    group: 'workspace',
    title: 'What broke overnight',
    summary: 'Failures and alerts since you logged off, worst first.',
    readsFrom: ['Harness CI', 'GitLab pipelines'],
    requires: ['harness', 'gitlab'],
    cron: '30 8 * * 1-5',
    prompt:
      'Tell me what broke since I logged off.\n\n' +
      'Go through the CI and deploy runs that failed overnight and the ' +
      'pipelines still red this morning.\n\n' +
      'For each one: what failed, when it started, whether it is still ' +
      'failing, and whether it looks like the same cause as something else ' +
      'in the list — one bad change breaking five pipelines is one entry.\n\n' +
      'Say which are still burning and which have already recovered, and put ' +
      'anything still down first. For the ones still down, say what you ' +
      'would check first. Read only — do not retry, cancel or deploy ' +
      'anything.',
  },
  {
    id: 'dependency-audit',
    group: 'workspace',
    title: 'Nightly dependency audit',
    summary: 'Outdated or vulnerable packages in this project.',
    readsFrom: ['This project'],
    requires: ['repo'],
    cron: '0 2 * * *',
    prompt:
      'Check this project for outdated or vulnerable dependencies. List what ' +
      'changed since the last check and flag anything security-related first.',
  },
  {
    id: 'test-health',
    group: 'workspace',
    title: 'Weekly test-health check',
    summary: 'Runs the suite and separates flaky tests from broken ones.',
    readsFrom: ['This project'],
    requires: ['repo'],
    cron: '0 9 * * 1',
    prompt:
      'Run the test suite and report failures. Call out any test that looks ' +
      'flaky rather than genuinely broken. Do not change any files.',
  },
];

/** The few shown on an empty page, where a whole catalogue is too much. */
export const FEATURED_TEMPLATE_IDS = [
  'mr-review-queue',
  'standup-prep',
  'mr-comments',
  'system-health',
];

export function templatesInGroup(group: TemplateGroup): Template[] {
  return TEMPLATES.filter((b) => b.group === group);
}

export function findTemplate(id: string): Template | undefined {
  return TEMPLATES.find((b) => b.id === id);
}

/** Case-insensitive match on the words a user would search by. */
export function searchTemplates(query: string): Template[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return TEMPLATES;
  return TEMPLATES.filter((b) =>
    [b.title, b.summary, ...b.readsFrom].join(' ').toLowerCase().includes(needle),
  );
}

/** The New task form's prefill. A draft, not a task: it has no id and no
 *  workspace, which the user picks in the form. It also carries no posture,
 *  delivery or notification choice, so the form opens on exactly the
 *  defaults a blank New task gets. */
export function templateDraft(template: Template): Partial<ScheduledTask> {
  return {
    title: template.title,
    prompt: template.prompt,
    schedule_type: 'cron',
    cron_expression: template.cron,
  };
}
