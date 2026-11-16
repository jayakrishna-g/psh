import assert from 'node:assert/strict';
import test from 'node:test';
import { readWorkspaceFileDrag } from '../src/renderer/src/features/files/lib/file-drag.ts';

test('file drops retain workspace-relative identity and remove duplicates', () => {
  assert.deepEqual(
    readWorkspaceFileDrag(
      JSON.stringify({
        workspaceId: 'ws',
        paths: ['src/a b.cpp', 'src/a b.cpp'],
      }),
      'ws',
    ),
    { workspaceId: 'ws', paths: ['src/a b.cpp'] },
  );
});

test('a different workspace or malformed drag cannot open a file', () => {
  for (const raw of [
    'null',
    '{}',
    '[1]',
    'invalid',
    JSON.stringify({ workspaceId: 'other', paths: ['main.py'] }),
  ]) {
    assert.equal(readWorkspaceFileDrag(raw, 'ws'), null);
  }
});

test('file drops reject absolute, escaping and ambiguous paths', () => {
  for (const path of [
    '/etc/passwd',
    '../secret',
    'src/../../secret',
    'C:/secret',
    'src\\main.py',
    'a\0b',
    '.',
    '',
    'src//main.py',
    'src/./main.py',
    1,
  ]) {
    assert.equal(
      readWorkspaceFileDrag(
        JSON.stringify({ workspaceId: 'ws', paths: [path] }),
        'ws',
      ),
      null,
    );
  }
});
