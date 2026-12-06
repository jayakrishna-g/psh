import assert from 'node:assert/strict';
import test from 'node:test';

import { readFileSync } from 'node:fs';
import { abbreviateHomePath, compactPath, workspaceDisplayPath } from '../src/renderer/src/lib/display-path.ts';

test('project locations abbreviate the home directory for display only', () => {
  assert.equal(abbreviateHomePath('/Users/me/DEV/psh'), '~/DEV/psh');
  assert.equal(abbreviateHomePath('/home/me'), '~');
  assert.equal(abbreviateHomePath('C:\\Users\\me\\src\\psh'), '~\\src\\psh');
  assert.equal(abbreviateHomePath('/opt/work/psh'), '/opt/work/psh');
  assert.equal(abbreviateHomePath('build-host:/srv/psh'), 'build-host:/srv/psh', 'remote locations stay as-is');
  assert.equal(abbreviateHomePath('/Users-shared/psh'), '/Users-shared/psh');
});

test('tool paths read relative to their workspace', () => {
  const root = '/Users/me/DEV/psh';
  assert.equal(workspaceDisplayPath('/Users/me/DEV/psh/desktop/src/app.ts', root), 'desktop/src/app.ts');
  assert.equal(workspaceDisplayPath('/Users/me/DEV/psh/package.json', `${root}/`), 'package.json', 'a trailing slash on the root is ignored');
  assert.equal(workspaceDisplayPath('/Users/me/DEV/psh/src/', root), 'src');
  assert.equal(workspaceDisplayPath(root, root), 'psh', 'the root itself reads as its folder name');
  assert.equal(workspaceDisplayPath('src/app.ts', root), 'src/app.ts', 'relative paths stay as given');
});

test('tool paths outside the workspace fall back to the home abbreviation', () => {
  const root = '/Users/me/DEV/psh';
  assert.equal(workspaceDisplayPath('/Users/me/.psh/skills/review.md', root), '~/.psh/skills/review.md');
  assert.equal(workspaceDisplayPath('/Users/me/DEV/psh-other/app.ts', root), '~/DEV/psh-other/app.ts', 'a sibling sharing the prefix is outside');
  assert.equal(workspaceDisplayPath('/tmp/build.log', root), '/tmp/build.log');
  assert.equal(workspaceDisplayPath('/Users/me/DEV/psh/app.ts', null), '~/DEV/psh/app.ts', 'no root known');
});

test('windows paths relativize regardless of separator', () => {
  assert.equal(workspaceDisplayPath('C:\\Users\\me\\psh\\src\\app.ts', 'C:\\Users\\me\\psh'), 'src/app.ts');
  assert.equal(workspaceDisplayPath('C:\\Users\\me\\notes.md', 'C:\\Users\\me\\psh'), '~\\notes.md');
});

test('a long path keeps its head and as much of its tail as fits', () => {
  assert.equal(compactPath('~/DEV/psh'), '~/DEV/psh', 'short paths stay whole');
  assert.equal(compactPath('~/DEV/psh.worktrees/psh/ui-improvements'), '~/…/psh/ui-improvements');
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
