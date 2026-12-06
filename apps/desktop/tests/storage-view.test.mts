import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { StorageNode, StorageUsageReport } from 'cairnly-runtime-bindings/storage';
import {
  categoryForPath,
  findStorageNode,
  isSameOrInside,
  knownEntryKey,
  relativeStoragePath,
  summarizeUnused,
} from '../src/renderer/src/features/settings/lib/storage-view.ts';

function node(path: string, bytes: number, children?: StorageNode[]): StorageNode {
  return {
    name: path.split(/[\\/]/).pop()!,
    path,
    kind: children ? 'directory' : 'file',
    bytes,
    fileCount: 1,
    modifiedAt: null,
    ...(children ? { children } : {}),
  };
}

test('paths compare on either separator, so Windows reports read the same', () => {
  assert.equal(isSameOrInside('C:\\Users\\me\\.cairnly', 'C:\\Users\\me\\.cairnly\\runtime'), true);
  assert.equal(isSameOrInside('/home/me/.cairnly', '/home/me/.cairnly/logs/desktop'), true);
  assert.equal(isSameOrInside('/home/me/.cairnly', '/home/me/.cairnly-beta'), false);
  assert.equal(relativeStoragePath('C:\\Users\\me\\.cairnly', 'C:\\Users\\me\\.cairnly\\runtime\\versions'), 'runtime/versions');
  assert.equal(knownEntryKey('C:\\Users\\me\\.cairnly', 'C:\\Users\\me\\.cairnly\\runtime\\versions'), 'storage_item_runtime_versions');
  assert.equal(knownEntryKey('/z', '/z/cairnly.db-wal'), 'storage_item_db_journal');
  assert.equal(knownEntryKey('/z', '/z/cairnly.db.pre-migration-20260924T225501Z-f685c449.bak'), 'storage_item_db_backup');
  assert.equal(knownEntryKey('/z', '/z/notes.txt'), null);
});

test('folders take their largest category and unused space is not counted twice', () => {
  const inactiveLogs = node('/z/logs/runtime/old', 300, [node('/z/logs/runtime/old/runtime.log.1', 250)]);
  const tree = node('/z', 1_000, [
    node('/z/runtime', 600, [node('/z/runtime/versions', 500, [node('/z/runtime/versions/1.0', 400)]), node('/z/runtime/toolchain', 100)]),
    node('/z/logs', 400, [node('/z/logs/runtime', 300, [inactiveLogs]), node('/z/logs/desktop/main.1.log', 50)]),
  ]);
  const report = {
    root: '/z',
    tree,
    otherLocations: [],
    categories: [
      { id: 'runtime', bytes: 500, paths: ['/z/runtime/versions'] },
      { id: 'logs', bytes: 400, paths: ['/z/logs'] },
      { id: 'toolchain', bytes: 100, paths: ['/z/runtime/toolchain'] },
    ],
    annotations: {
      '/z/runtime/versions/1.0': { usage: 'unused', reason: 'old-runtime' },
      '/z/logs/runtime/old': { usage: 'unused', reason: 'inactive-logs' },
      '/z/logs/runtime/old/runtime.log.1': { usage: 'unused', reason: 'rotated-log' },
      '/z/logs/desktop/main.1.log': { usage: 'unused', reason: 'rotated-log' },
    },
  } as unknown as StorageUsageReport;

  assert.equal(categoryForPath(report, '/z/runtime'), 'runtime');
  assert.equal(categoryForPath(report, '/z/runtime/toolchain/node'), 'toolchain');
  assert.equal(findStorageNode(tree, '/z/logs/runtime/old')?.bytes, 300);

  assert.deepEqual(summarizeUnused(report), [
    { reason: 'old-runtime', count: 1, bytes: 400, paths: ['/z/runtime/versions/1.0'], parentPath: '/z/runtime/versions' },
    { reason: 'inactive-logs', count: 1, bytes: 300, paths: ['/z/logs/runtime/old'], parentPath: '/z/logs/runtime' },
    { reason: 'rotated-log', count: 1, bytes: 50, paths: ['/z/logs/desktop/main.1.log'], parentPath: '/z/logs' },
  ]);
});
