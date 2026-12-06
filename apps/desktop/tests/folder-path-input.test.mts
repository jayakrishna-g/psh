import assert from 'node:assert/strict';
import test from 'node:test';

import {
  completeTypedPath,
  completionSource,
  homeRelativePath,
  matchingFolders,
  parentFolderPath,
  resolveTypedFolder,
} from '../src/renderer/src/features/files/lib/folder-path-input.ts';
import { remoteProjectFolders } from '../src/renderer/src/features/workspace/lib/remote-project-folders.ts';

const dir = (name: string) => ({ name, path: `/home/ada/${name}`, kind: 'directory' });
const file = (name: string) => ({ name, path: `/home/ada/${name}`, kind: 'file' });

test('a typed path names a folder from the top, from home, or inside the folder on screen', () => {
  assert.equal(resolveTypedFolder('/data//repos/', '/srv'), '/data/repos');
  assert.equal(resolveTypedFolder('~/code/', '/srv'), '~/code');
  assert.equal(resolveTypedFolder('/', '/srv'), '/');
  assert.equal(resolveTypedFolder('src', '/home/ada'), '/home/ada/src');
  assert.equal(resolveTypedFolder('src', '/'), '/src');
  assert.equal(resolveTypedFolder('  ', '/srv'), null);
});

test('completions list the folder before the last slash, filtered by the name after it', () => {
  assert.deepEqual(completionSource('~/co', '/srv'), { folder: '~', partial: 'co' });
  assert.deepEqual(completionSource('/ho', '/srv'), { folder: '/', partial: 'ho' });
  assert.deepEqual(completionSource('/home/ada/', '/srv'), { folder: '/home/ada', partial: '' });
  assert.deepEqual(completionSource('sr', '/home/ada'), { folder: '/home/ada', partial: 'sr' });
  assert.deepEqual(completionSource('src/comp', '/home/ada'), { folder: '/home/ada/src', partial: 'comp' });
  // Home itself lists once a slash follows it.
  assert.equal(completionSource('~', '/srv'), null);
  assert.equal(completionSource('', '/srv'), null);
});

test('completing keeps what was typed and opens the chosen folder for the next name', () => {
  assert.equal(completeTypedPath('~/co', 'code'), '~/code/');
  assert.equal(completeTypedPath('sr', 'src'), 'src/');
  assert.equal(completeTypedPath('/', 'data'), '/data/');
});

test('folders starting with the typed name come before those containing it; files never match', () => {
  const entries = [dir('decode'), dir('Codex'), file('core.txt'), dir('code'), dir('docs')];
  assert.deepEqual(matchingFolders(entries, 'co').map((entry) => entry.name), ['Codex', 'code', 'decode']);
  assert.deepEqual(matchingFolders(entries, '').map((entry) => entry.name), ['decode', 'Codex', 'code', 'docs']);
  assert.deepEqual(matchingFolders(entries, '', 2).map((entry) => entry.name), ['decode', 'Codex']);
});

test('parent folders and home-relative names', () => {
  assert.equal(parentFolderPath('/home/ada/code/'), '/home/ada');
  assert.equal(parentFolderPath('/data'), '/');
  assert.equal(parentFolderPath('~/code'), '~');
  assert.equal(parentFolderPath('/'), null);
  assert.equal(parentFolderPath('~'), null);
  assert.equal(homeRelativePath('/home/ada/code', '/home/ada'), '~/code');
  assert.equal(homeRelativePath('/home/ada', '/home/ada'), '~');
  assert.equal(homeRelativePath('/home/adam/x', '/home/ada'), '/home/adam/x');
  assert.equal(homeRelativePath('/srv/x', null), '/srv/x');
});

test('places on a machine are the folders already holding its projects, most used first', () => {
  const machine = { host: 'box.example', user: 'ada', port: 22 };
  const projects = [
    { host: 'box.example', user: 'ada', port: 22, remoteRoot: '/srv/repos/cairnly', updatedAt: '2026-10-01T00:00:00Z' },
    // An SSH config alias supplied the user; the host was saved as typed.
    { host: 'BOX.example ', user: '', port: 22, remoteRoot: '/srv/repos/harness/', updatedAt: '2026-09-01T00:00:00Z' },
    { host: 'box.example', user: 'ada', port: 22, remoteRoot: '/home/ada/code/tools', updatedAt: '2026-10-05T00:00:00Z' },
    { host: 'box.example', user: 'ada', port: 22, remoteRoot: '/opt/app', updatedAt: '2026-10-06T00:00:00Z' },
    // The top level and home as typed are always offered, so they never repeat.
    { host: 'box.example', user: 'ada', port: 22, remoteRoot: '/scratch' },
    { host: 'box.example', user: 'ada', port: 22, remoteRoot: '~/notes' },
    // Someone else's account, another port, another machine.
    { host: 'box.example', user: 'bob', port: 22, remoteRoot: '/srv/other/x' },
    { host: 'box.example', user: 'ada', port: 2222, remoteRoot: '/srv/elsewhere/x' },
    { host: 'other.example', user: 'ada', port: 22, remoteRoot: '/srv/foreign/x' },
  ];
  assert.deepEqual(remoteProjectFolders(projects, machine), ['/srv/repos', '/opt', '/home/ada/code']);
  assert.deepEqual(remoteProjectFolders(projects, machine, 2), ['/srv/repos', '/opt']);
  assert.deepEqual(remoteProjectFolders([], machine), []);
});
