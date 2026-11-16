import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_WORKTREE_PATH_SEGMENT_BYTES,
  safeWorktreePathSegment,
} from '../src/shared/worktree-path.ts';

test('unsafe or empty path segments are normalized', () => {
  assert.equal(safeWorktreePathSegment('../'), 'worktree');
  assert.equal(safeWorktreePathSegment('feat\\windows:name'), 'feat-windows-name');
});

test('Windows reserved device names are made safe', () => {
  for (const [name, expected] of [
    ['CON', '_CON'],
    ['prn', '_prn'],
    ['Aux', '_Aux'],
    ['NUL', '_NUL'],
    ['COM1', '_COM1'],
    ['com9.log', '_com9.log'],
    ['LPT1.', '_LPT1'],
    ['lpt9.txt   ', '_lpt9.txt'],
  ]) {
    assert.equal(safeWorktreePathSegment(name), expected);
  }
});

test('similar non-device names remain unchanged', () => {
  for (const name of ['console', 'COM0', 'COM10', 'LPT0', 'LPT10', 'NUL-safe']) {
    assert.equal(safeWorktreePathSegment(name), name);
  }
});

test('long path segments are deterministically capped by UTF-8 byte length', () => {
  const name = '工作区'.repeat(100);
  const first = safeWorktreePathSegment(name);
  const second = safeWorktreePathSegment(name);

  assert.equal(first, second);
  assert.equal(Buffer.byteLength(first, 'utf8') <= MAX_WORKTREE_PATH_SEGMENT_BYTES, true);
  assert.match(first, /-[0-9a-f]{12}$/);
});

test('distinct long path segments retain distinct hash suffixes', () => {
  const sharedPrefix = 'workspace-'.repeat(40);
  const left = safeWorktreePathSegment(`${sharedPrefix}left`);
  const right = safeWorktreePathSegment(`${sharedPrefix}right`);

  assert.notEqual(left, right);
  assert.equal(Buffer.byteLength(left, 'utf8') <= MAX_WORKTREE_PATH_SEGMENT_BYTES, true);
  assert.equal(Buffer.byteLength(right, 'utf8') <= MAX_WORKTREE_PATH_SEGMENT_BYTES, true);
});
