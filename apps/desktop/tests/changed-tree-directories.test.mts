import assert from 'node:assert/strict';
import test from 'node:test';
import { changedTreeDirectories } from '../src/renderer/src/features/files/lib/changed-tree-directories.ts';

test('ignored descendants and ignored directories never create folder indicators', () => {
  assert.deepEqual(
    [
      ...changedTreeDirectories([
        { path: 'cache/', status: 'ignored' },
        { path: 'cache/deep/file.log', status: 'ignored' },
        { path: '.git/logs/HEAD', status: 'ignored' },
      ]),
    ],
    [],
  );
});

test('mixed directories retain indicators for real changes at every ancestor', () => {
  assert.deepEqual(
    [
      ...changedTreeDirectories([
        { path: 'src/cache.log', status: 'ignored' },
        { path: 'src/deep/main.py', status: 'modified' },
        { path: 'src/deep/new.py', status: 'untracked' },
        { path: 'removed/file.py', status: 'deleted' },
      ]),
    ],
    ['src/', 'src/deep/', 'removed/'],
  );
});

test('clearing changes removes indicators even when ignored entries remain', () => {
  assert.equal(
    changedTreeDirectories([{ path: 'src/generated.log', status: 'ignored' }])
      .size,
    0,
  );
  assert.equal(
    changedTreeDirectories([{ path: 'root.py', status: 'modified' }]).size,
    0,
  );
});
