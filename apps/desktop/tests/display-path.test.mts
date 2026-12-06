import assert from 'node:assert/strict';
import test from 'node:test';

import { readFileSync } from 'node:fs';
import { abbreviateHomePath, compactPath, workspaceDisplayPath } from '../src/renderer/src/lib/display-path.ts';

test('project locations abbreviate the home directory for display only', () => {
  assert.equal(abbreviateHomePath('/Users/me/DEV/cairnly'), '~/DEV/cairnly');
  assert.equal(abbreviateHomePath('/home/me'), '~');
  assert.equal(abbreviateHomePath('C:\\Users\\me\\src\\cairnly'), '~\\src\\cairnly');
  assert.equal(abbreviateHomePath('/opt/work/cairnly'), '/opt/work/cairnly');
  assert.equal(abbreviateHomePath('build-host:/srv/cairnly'), 'build-host:/srv/cairnly', 'remote locations stay as-is');
  assert.equal(abbreviateHomePath('/Users-shared/cairnly'), '/Users-shared/cairnly');
});

test('tool paths read relative to their workspace', () => {
  const root = '/Users/me/DEV/cairnly';
  assert.equal(workspaceDisplayPath('/Users/me/DEV/cairnly/desktop/src/app.ts', root), 'desktop/src/app.ts');
  assert.equal(workspaceDisplayPath('/Users/me/DEV/cairnly/package.json', `${root}/`), 'package.json', 'a trailing slash on the root is ignored');
  assert.equal(workspaceDisplayPath('/Users/me/DEV/cairnly/src/', root), 'src');
  assert.equal(workspaceDisplayPath(root, root), 'cairnly', 'the root itself reads as its folder name');
  assert.equal(workspaceDisplayPath('src/app.ts', root), 'src/app.ts', 'relative paths stay as given');
});

test('tool paths outside the workspace fall back to the home abbreviation', () => {
  const root = '/Users/me/DEV/cairnly';
  assert.equal(workspaceDisplayPath('/Users/me/.cairnly/skills/review.md', root), '~/.cairnly/skills/review.md');
  assert.equal(workspaceDisplayPath('/Users/me/DEV/cairnly-other/app.ts', root), '~/DEV/cairnly-other/app.ts', 'a sibling sharing the prefix is outside');
  assert.equal(workspaceDisplayPath('/tmp/build.log', root), '/tmp/build.log');
  assert.equal(workspaceDisplayPath('/Users/me/DEV/cairnly/app.ts', null), '~/DEV/cairnly/app.ts', 'no root known');
});

test('windows paths relativize regardless of separator', () => {
  assert.equal(workspaceDisplayPath('C:\\Users\\me\\cairnly\\src\\app.ts', 'C:\\Users\\me\\cairnly'), 'src/app.ts');
  assert.equal(workspaceDisplayPath('C:\\Users\\me\\notes.md', 'C:\\Users\\me\\cairnly'), '~\\notes.md');
});

test('a long path keeps its head and as much of its tail as fits', () => {
  assert.equal(compactPath('~/DEV/cairnly'), '~/DEV/cairnly', 'short paths stay whole');
  assert.equal(compactPath('~/DEV/cairnly.worktrees/cairnly/ui-improvements'), '~/…/cairnly/ui-improvements');
  assert.equal(compactPath('/home/me/projects/vision/lane-change', 26), '/…/vision/lane-change');
  // A last folder longer than the room is still the one shown; CSS clips it.
  assert.equal(compactPath('~/DEV/a-very-long-project-folder-name-indeed', 20), '~/…/a-very-long-project-folder-name-indeed');
});

test('a chat\'s hover card names where it works, how, and how full its context is', () => {
  const en = JSON.parse(readFileSync(new URL('../../../packages/localization/renderer/en/sidebar.json', import.meta.url), 'utf8'));
  const zh = JSON.parse(readFileSync(new URL('../../../packages/localization/renderer/zh-CN/sidebar.json', import.meta.url), 'utf8'));
  for (const locale of [en, zh]) {
    for (const key of [
      'hover_project', 'hover_branch', 'hover_worktree', 'hover_context_value',
      'hover_context_used_value', 'hover_context_window_value', 'hover_tokens_split',
      'hover_updated_line', 'hover_created_line',
    ]) {
      assert.ok(locale[key], key);
    }
    for (const key of ['hover_folder', 'hover_host', 'hover_created', 'hover_mode', 'hover_tasks', 'hover_tasks_value']) {
      assert.equal(locale[key], undefined, key);
    }
  }
});
