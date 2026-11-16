/**
 * MR Hub review surface: tabbed view, inline comments, approve + merge.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  countDiffLines,
  isNoisePath,
  rankImportantChanges,
  sensitiveReasons,
} from '../src/renderer/src/features/mr-hub/lib/important-changes.js';
import { perspectiveForMr } from '../src/renderer/src/features/mr-hub/lib/mr-perspective.js';
import {
  orderUnresolvedReviewThreads,
  parseReviewDiscussions,
  reviewThreadsToAnnotations,
} from '../src/renderer/src/features/mr-hub/lib/review-discussions.js';
import {
  applyReviewNavigationSelection,
  revealReviewElementWhenReady,
} from '../src/renderer/src/features/mr-hub/lib/review-navigation.js';

const mkChange = (path: string, added: number, removed = 0) => ({
  old_path: path,
  new_path: path,
  diff: [
    `--- a/${path}`,
    `+++ b/${path}`,
    ...Array(added).fill('+added line'),
    ...Array(removed).fill('-removed line'),
  ].join('\n'),
});

// ---------------------------------------------------------------------------
// Important-changes ranking
// ---------------------------------------------------------------------------
test('diff line counting ignores the +++/--- file headers', () => {
  assert.deepEqual(countDiffLines(mkChange('a.ts', 3, 2).diff), {
    added: 3,
    removed: 2,
  });
});

test('lockfiles and generated output count as noise; source does not', () => {
  for (const noisy of [
    'package-lock.json',
    'pnpm-lock.yaml',
    'uv.lock',
    'src/__snapshots__/a.snap',
    'dist/bundle.js',
    'app/api.pb.go',
  ]) {
    assert.equal(isNoisePath(noisy), true, `${noisy} should be noise`);
  }
  assert.equal(isNoisePath('src/features/mr-hub/api.ts'), false);
});

test('sensitive paths are recognised with a reason', () => {
  assert.deepEqual(sensitiveReasons('clients/admin/frontend/src/lib/auth.ts'), [
    'credentials',
  ]);
  assert.ok(
    sensitiveReasons('cicd/kustomize/app/00-deployment.yaml').includes(
      'deployment',
    ),
  );
  assert.ok(
    sensitiveReasons('server/migrations/0007_add_col.py').includes(
      'data migration',
    ),
  );
  assert.deepEqual(sensitiveReasons('src/utils/format.ts'), []);
});

test('a tiny auth change outranks a huge refactor', () => {
  const ranked = rankImportantChanges([
    mkChange('src/big-refactor.ts', 900),
    mkChange('clients/admin/src/lib/auth.ts', 3),
  ]);

  assert.equal(ranked[0].path, 'clients/admin/src/lib/auth.ts');
  assert.deepEqual(ranked[0].reasons, ['credentials']);
});

test('lockfile churn never outranks real code', () => {
  const ranked = rankImportantChanges([
    mkChange('package-lock.json', 5000),
    mkChange('src/thing.ts', 10),
  ]);

  assert.deepEqual(
    ranked.map((c) => c.path),
    ['src/thing.ts'],
  );
});

test('an all-noise MR still lists something rather than nothing', () => {
  const ranked = rankImportantChanges([mkChange('package-lock.json', 10)]);

  assert.deepEqual(
    ranked.map((c) => c.path),
    ['package-lock.json'],
  );
});

test('the list is capped so a 500-file MR stays reviewable', () => {
  const many = Array.from({ length: 200 }, (_, i) =>
    mkChange(`src/file-${i}.ts`, i + 1),
  );

  assert.equal(rankImportantChanges(many).length, 12);
  assert.equal(rankImportantChanges(many, 5).length, 5);
});

test('new, deleted and renamed files are flagged', () => {
  const ranked = rankImportantChanges([
    {
      old_path: 'a.ts',
      new_path: 'b.ts',
      diff: '+x',
      new_file: false,
      deleted_file: false,
    } as never,
  ]);

  assert.equal(ranked[0].isRenamed, true);
});

test('personal MR scopes choose the matching workflow and All infers authorship', () => {
  const mine = { author: { id: 1, username: 'jayakrishna' } };
  const theirs = { author: { id: 2, username: 'reviewer' } };

  assert.equal(
    perspectiveForMr('created_by_me', theirs, 'jayakrishna'),
    'creator',
  );
  assert.equal(
    perspectiveForMr('assigned_to_me', mine, 'jayakrishna'),
    'reviewer',
  );
  assert.equal(perspectiveForMr('all', mine, 'JAYAKRISHNA'), 'creator');
  assert.equal(perspectiveForMr('all', theirs, 'jayakrishna'), 'reviewer');
});

test('GitLab diff discussions become side-aware Pierre annotations', () => {
  const threads = parseReviewDiscussions([
    {
      id: 'new-thread',
      notes: [
        {
          id: 1,
          body: 'Please simplify this.',
          created_at: '2026-08-23T08:00:00Z',
          resolved: false,
          position: {
            old_path: 'src/old-name.ts',
            new_path: 'src/new-name.ts',
            new_line: 18,
          },
          author: { username: 'reviewer' },
        },
        {
          id: 2,
          body: 'Agreed.',
          created_at: '2026-08-23T08:05:00Z',
          resolved: false,
          author: { username: 'author' },
        },
      ],
    },
    {
      id: 'old-thread',
      notes: [
        {
          id: 3,
          body: 'Why remove this?',
          created_at: '2026-08-23T07:00:00Z',
          resolved: true,
          position: {
            old_path: 'src/deleted.ts',
            new_path: 'src/deleted.ts',
            old_line: 7,
          },
        },
      ],
    },
  ]);

  assert.equal(threads.length, 2);
  assert.equal(threads[0].notes.length, 2, 'replies stay in their thread');
  assert.deepEqual(reviewThreadsToAnnotations(threads), [
    {
      filePaths: ['src/new-name.ts', 'src/old-name.ts'],
      side: 'additions',
      lineNumber: 18,
      metadata: threads[0],
    },
    {
      filePaths: ['src/deleted.ts'],
      side: 'deletions',
      lineNumber: 7,
      metadata: threads[1],
    },
  ]);
});

test('multiline review threads attach to the range end', () => {
  const [thread] = parseReviewDiscussions([
    {
      id: 'range-thread',
      notes: [
        {
          id: 4,
          body: 'This range needs a test.',
          position: {
            old_path: 'src/range.ts',
            new_path: 'src/range.ts',
            old_line: 20,
            new_line: 22,
            line_range: {
              end: { type: 'old', old_line: 24, new_line: 26 },
            },
          },
        },
      ],
    },
  ]);

  assert.deepEqual(thread.position, {
    oldPath: 'src/range.ts',
    newPath: 'src/range.ts',
    side: 'deletions',
    line: 24,
  });
});

test('file-level discussions use Pierre line zero instead of falling back to the rail', () => {
  const threads = parseReviewDiscussions([
    {
      id: 'file-thread',
      notes: [
        {
          id: 5,
          body: 'This whole file needs another pass.',
          position: {
            position_type: 'file',
            old_path: 'src/file.ts',
            new_path: 'src/file.ts',
          },
        },
      ],
    },
  ]);

  assert.deepEqual(reviewThreadsToAnnotations(threads), [
    {
      filePaths: ['src/file.ts'],
      side: 'additions',
      lineNumber: 0,
      metadata: threads[0],
    },
  ]);
});

test('unresolved review navigation counts threads once and follows diff order', () => {
  const threads = parseReviewDiscussions([
    {
      id: 'later-file',
      notes: [
        {
          id: 1,
          body: 'First note',
          resolved: false,
          position: {
            old_path: 'src/z.ts',
            new_path: 'src/z.ts',
            new_line: 12,
          },
        },
        { id: 2, body: 'A reply does not add another stop.' },
      ],
    },
    {
      id: 'resolved',
      notes: [
        {
          id: 3,
          body: 'Already handled',
          resolved: true,
          position: {
            old_path: 'src/a.ts',
            new_path: 'src/a.ts',
            new_line: 1,
          },
        },
      ],
    },
    {
      id: 'earlier-file',
      notes: [
        {
          id: 4,
          body: 'Review this first',
          resolved: false,
          position: {
            old_path: 'src/a.ts',
            new_path: 'src/a.ts',
            new_line: 8,
          },
        },
      ],
    },
  ]);

  assert.deepEqual(
    orderUnresolvedReviewThreads(threads).map((thread) => thread.id),
    ['earlier-file', 'later-file'],
  );
});

test('review navigation waits until Pierre has rendered the annotation slot', () => {
  const frames: FrameRequestCallback[] = [];
  const scrollCalls: ScrollIntoViewOptions[] = [];
  const focusCalls: FocusOptions[] = [];
  let rendered = false;
  const element = {
    isConnected: true,
    getClientRects: () => ({ length: rendered ? 1 : 0 }),
    scrollIntoView: (options: ScrollIntoViewOptions) =>
      scrollCalls.push(options),
    focus: (options: FocusOptions) => focusCalls.push(options),
  };

  revealReviewElementWhenReady(() => element, {
    requestFrame: (callback) => frames.push(callback),
    cancelFrame: () => undefined,
  });

  assert.equal(scrollCalls.length, 0, 'an unslotted annotation cannot scroll');
  assert.equal(
    frames.length,
    1,
    'navigation should retry after Pierre renders',
  );

  rendered = true;
  frames.shift()?.(16);

  assert.deepEqual(scrollCalls, [{ behavior: 'smooth', block: 'center' }]);
  assert.deepEqual(focusCalls, [{ preventScroll: true }]);
});

test('manual file selection wins after a review navigation request is consumed', () => {
  const navigated = applyReviewNavigationSelection(
    { selectedPath: 'src/first.ts', handledRequestKey: null },
    'project-1:mr-2:request-3:thread-4',
    'src/commented.ts',
  );
  assert.equal(navigated.selectedPath, 'src/commented.ts');

  const manuallySelected = {
    ...navigated,
    selectedPath: 'src/another-file.ts',
  };
  const staleReplay = applyReviewNavigationSelection(
    manuallySelected,
    'project-1:mr-2:request-3:thread-4',
    'src/commented.ts',
  );

  assert.deepEqual(staleReplay, manuallySelected);
});
