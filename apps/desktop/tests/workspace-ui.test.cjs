const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');

function source(relativePath) {
  return readFileSync(path.join(root, relativePath), 'utf8');
}

test('worktree removal is a soft workspace removal that preserves Git state', () => {
  const english = JSON.parse(source('../../packages/localization/renderer/en/sidebar.json'));
  assert.match(english.remove_worktree_desc, /remain on disk/i);
  assert.match(english.remove_worktree_desc, /Git worktree registration/i);
  assert.equal(english.remove_worktree_title, 'Remove worktree workspace');
  assert.equal(english.keep_worktree_files, 'Remove from Cairnly');
  assert.equal('delete_worktree_files' in english, false);
  assert.equal('force_delete_worktree' in english, false);
});

test('workspace removal asks again before stopping active agents', () => {
  const english = JSON.parse(source('../../packages/localization/renderer/en/sidebar.json'));
  assert.match(english.active_agents_removal_desc, /active agent/i);
  assert.match(english.active_agents_removal_desc, /Files will remain on disk/i);
});
