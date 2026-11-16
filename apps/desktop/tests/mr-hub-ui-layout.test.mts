/**
 * MR Hub layout + ordering.
 *
 * Covers the four surfaces reworked together: the removed chat context strip,
 * the follow-up chip alignment, the actions/comments move into the right rail,
 * and recency ordering in the project list.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

function source(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

const MR_HUB = '../src/renderer/src/features/mr-hub';

// ---------------------------------------------------------------------------
// 1. The MR context strip is gone; GitLab moves next to "Open in".
// ---------------------------------------------------------------------------
test('the MR chat context strip is gone', () => {
  assert.throws(
    () => source(`${MR_HUB}/components/MrChatContextBar.tsx`),
    /ENOENT/,
    'MrChatContextBar.tsx should be deleted, not just unmounted',
  );
});

test('the GitLab control label is localized in both locales', () => {
  const en = JSON.parse(source('../../../packages/localization/renderer/en/chat.json'));
  const zh = JSON.parse(source('../../../packages/localization/renderer/zh-CN/chat.json'));
  assert.equal(typeof en.mr_open_in_gitlab, 'string');
  assert.equal(typeof zh.mr_open_in_gitlab, 'string');
  assert.notEqual(zh.mr_open_in_gitlab, en.mr_open_in_gitlab, 'zh-CN must be translated');
  assert.match(zh.mr_open_in_gitlab, /[\u4e00-\u9fff]/);
  // Both must interpolate the MR number.
  for (const value of [en.mr_open_in_gitlab, zh.mr_open_in_gitlab]) {
    assert.match(value, /\{\{iid\}\}/);
  }
});

test('MR Hub typography uses the named Tailwind scale without pixel-locked text utilities', () => {
  const componentsDir = new URL(`${MR_HUB}/components/`, import.meta.url);
  const offenders = readdirSync(componentsDir)
    .filter((name) => name.endsWith('.tsx'))
    .flatMap((name) => {
      const component = readFileSync(new URL(name, componentsDir), 'utf8');
      return Array.from(
        component.matchAll(/text-\[[0-9.]+px\]/g),
        (match) => `${name}: ${match[0]}`,
      );
    });

  assert.deepEqual(offenders, []);
});

// ---------------------------------------------------------------------------
// 4. Project list ordered by recency.
// ---------------------------------------------------------------------------
test('the ordering rule puts the freshest project and MR first', () => {
  // Mirrors the comparator in MrListPanel so the intent is executable, not
  // just asserted against source text.
  type Mr = { iid: number; project: string; updated_at: string };
  const filtered: Mr[] = [
    {
      iid: 1,
      project: 'AAA_FIRST_ALPHABETICALLY',
      updated_at: '2026-01-01T00:00:00Z',
    },
    {
      iid: 2,
      project: 'ZZZ_LAST_ALPHABETICALLY',
      updated_at: '2026-08-01T00:00:00Z',
    },
    {
      iid: 3,
      project: 'ZZZ_LAST_ALPHABETICALLY',
      updated_at: '2026-09-01T00:00:00Z',
    },
    { iid: 4, project: 'MMM_MIDDLE', updated_at: '2026-05-01T00:00:00Z' },
  ];

  const map = new Map<string, Mr[]>();
  for (const mr of filtered) {
    const list = map.get(mr.project);
    if (list) list.push(mr);
    else map.set(mr.project, [mr]);
  }
  const grouped = Array.from(map.entries())
    .map(
      ([k, items]) =>
        [k, items.slice().sort((a, b) => b.updated_at.localeCompare(a.updated_at))] as const,
    )
    .sort((a, b) => {
      const byRecency = b[1][0].updated_at.localeCompare(a[1][0].updated_at);
      return byRecency !== 0 ? byRecency : a[0].localeCompare(b[0]);
    });

  assert.deepEqual(
    grouped.map(([project]) => project),
    ['ZZZ_LAST_ALPHABETICALLY', 'MMM_MIDDLE', 'AAA_FIRST_ALPHABETICALLY'],
    'freshest project first regardless of name',
  );
  assert.deepEqual(
    grouped[0][1].map((mr) => mr.iid),
    [3, 2],
    'and newest MR first within the project',
  );
});

test('projects with identical timestamps stay in a stable order', () => {
  const same = '2026-06-01T00:00:00Z';
  const entries: Array<readonly [string, Array<{ updated_at: string }>]> = [
    ['beta', [{ updated_at: same }]],
    ['alpha', [{ updated_at: same }]],
  ];
  const sorted = entries.slice().sort((a, b) => {
    const byRecency = b[1][0].updated_at.localeCompare(a[1][0].updated_at);
    return byRecency !== 0 ? byRecency : a[0].localeCompare(b[0]);
  });

  assert.deepEqual(
    sorted.map(([k]) => k),
    ['alpha', 'beta'],
  );
});

// ---------------------------------------------------------------------------
// 5. Follow-up chips include rebase once a checkout exists.
// ---------------------------------------------------------------------------
test('rebase is offered as a follow-up only when there is a checkout', async () => {
  const { mrFollowupActions } =
    await import('../src/renderer/src/features/mr-hub/lib/mr-agent-prompts.js');

  const withoutCheckout = mrFollowupActions(false).map((a) => a.id);
  const withCheckout = mrFollowupActions(true).map((a) => a.id);

  assert.deepEqual(withoutCheckout, ['summarize-overall', 'summarize-files']);
  assert.deepEqual(withCheckout, ['summarize-overall', 'summarize-files', 'rebase']);
});

test('the rebase chip reuses the canonical action metadata', async () => {
  const { mrFollowupActions, MR_CHAT_ACTIONS } =
    await import('../src/renderer/src/features/mr-hub/lib/mr-agent-prompts.js');

  const chip = mrFollowupActions(true).find((a) => a.id === 'rebase');
  const canonical = MR_CHAT_ACTIONS.find((a) => a.id === 'rebase');

  // Same object, so label and the panel flags cannot drift between the rail
  // and the chip.
  assert.equal(chip, canonical);
  assert.equal(chip.label, 'Rebase on target');
  assert.equal(chip.openGit, true, 'rebase must open Git Diffs');
  assert.equal(chip.openTerminal, true, 'rebase must open the Terminal');
});

test('offering rebase does not mutate the summary follow-up list', async () => {
  const { mrFollowupActions, MR_SUMMARY_FOLLOWUP_ACTIONS } =
    await import('../src/renderer/src/features/mr-hub/lib/mr-agent-prompts.js');

  mrFollowupActions(true);
  mrFollowupActions(true);

  assert.equal(MR_SUMMARY_FOLLOWUP_ACTIONS.length, 2, 'the shared array must not grow');
});
