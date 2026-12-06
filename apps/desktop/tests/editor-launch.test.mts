import assert from 'node:assert/strict';
import test from 'node:test';

import { buildEditorArgs } from '../src/main/editors/launch-target.ts';

const aliasTarget = {
  kind: 'ssh',
  host: '10.0.0.42',
  user: 'developer',
  port: 22022,
  configAlias: 'build-node-via-bastion',
  remotePath: '/workspace/cairnly',
} as const;

test('remote editor launch preserves the configured SSH alias', () => {
  assert.deepEqual(buildEditorArgs('vscode', aliasTarget), [
    '--remote',
    'ssh-remote+build-node-via-bastion',
    '/workspace/cairnly',
  ]);
  assert.deepEqual(buildEditorArgs('cursor', aliasTarget), [
    '--remote',
    'ssh-remote+build-node-via-bastion',
    '/workspace/cairnly',
  ]);
  assert.deepEqual(buildEditorArgs('zed', aliasTarget), [
    'ssh://build-node-via-bastion/workspace/cairnly',
  ]);
});

test('remote editor launch falls back to explicit SSH coordinates', () => {
  const target = {
    kind: 'ssh',
    host: 'example.test',
    user: 'developer',
    port: 22022,
    remotePath: 'workspace/cairnly',
  } as const;

  assert.deepEqual(buildEditorArgs('vscode', target), [
    '--remote',
    'ssh-remote+developer@example.test:22022',
    'workspace/cairnly',
  ]);
  assert.deepEqual(buildEditorArgs('zed', target), [
    'ssh://developer@example.test:22022/workspace/cairnly',
  ]);
});
