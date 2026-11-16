import assert from 'node:assert/strict';
import test from 'node:test';

import { FileTree } from '@pierre/trees';

import { subscribeToDirectoryExpansions } from '../src/renderer/src/features/files/lib/lazy-tree-expansion.ts';

test('lazy tree loading requests a directory when it is expanded', () => {
  const tree = new FileTree({
    paths: ['ignored-output/'],
    initialExpansion: 'closed',
  });
  const requested: string[] = [];
  const unsubscribe = subscribeToDirectoryExpansions(
    tree,
    ['ignored-output/'],
    (path) => requested.push(path),
  );

  try {
    const directory = tree.getItem('ignored-output/');
    assert(directory?.isDirectory());
    directory.expand();
    directory.collapse();
    directory.expand();

    assert.deepEqual(requested, ['ignored-output/', 'ignored-output/']);
  } finally {
    unsubscribe();
    tree.cleanUp();
  }
});

test('initially expanded directories are requested immediately', () => {
  const tree = new FileTree({
    paths: ['src/'],
    initialExpansion: 'open',
  });
  const requested: string[] = [];
  const unsubscribe = subscribeToDirectoryExpansions(
    tree,
    ['src/'],
    (path) => requested.push(path),
  );

  try {
    assert.deepEqual(requested, ['src/']);
  } finally {
    unsubscribe();
    tree.cleanUp();
  }
});
