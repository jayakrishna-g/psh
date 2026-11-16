import assert from 'node:assert/strict';
import test from 'node:test';

import type { MergeRequestChange } from '../src/renderer/src/features/mr-hub/types.ts';
import {
  buildFolderRollup,
  chooseRollupDepth,
  formatFolderRollup,
} from '../src/renderer/src/features/mr-hub/lib/mr-folder-rollup.ts';

function change(
  path: string,
  opts: Partial<MergeRequestChange> = {},
): MergeRequestChange {
  return {
    old_path: path,
    new_path: path,
    diff: '@@ -1 +1 @@\n-a\n+b\n',
    ...opts,
  };
}

test('chooseRollupDepth uses 2 levels when all files share one top dir', () => {
  assert.equal(
    chooseRollupDepth([
      'desktop-stack/runtime/a.ts',
      'desktop-stack/desktop/b.ts',
    ]),
    2,
  );
  assert.equal(
    chooseRollupDepth(['mcp-servers/a.py', 'desktop-stack/b.ts', 'README.md']),
    1,
  );
});

test('buildFolderRollup groups by module and counts statuses', () => {
  const groups = buildFolderRollup([
    change('mcp-servers/mr-hub/main.py', { new_file: true }),
    change('mcp-servers/mr-hub/ci_logs.py'),
    change('desktop-stack/runtime/api.py', { deleted_file: true }),
    change('README.md'),
  ]);
  assert.equal(groups.length, 3);
  assert.equal(groups[0]?.folder, 'mcp-servers');
  assert.equal(groups[0]?.files, 2);
  assert.equal(groups[0]?.added, 1);
  assert.equal(groups[0]?.modified, 1);
  assert.equal(groups.find((g) => g.folder === '(root)')?.files, 1);
});

test('formatFolderRollup emits a compact index without diffs', () => {
  const text = formatFolderRollup([
    change('agents/consolidated/worker.py'),
    change('agents/consolidated/tests/t.py', { new_file: true }),
  ]);
  assert.match(text, /Folder change rollup/);
  assert.match(text, /agents\/consolidated/);
  assert.doesNotMatch(text, /@@/);
});
