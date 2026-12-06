import assert from 'node:assert/strict';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';

import {
  buildWorkspaceDeepLink,
  parseWorkspaceDeepLink,
  parseWorkspaceOpenRequest,
  resolveWorkspaceDirectory,
  workspaceProtocolScheme,
} from '../src/main/app/workspace-open.ts';
import {
  bufferWorkspaceOpenEvents,
  type WorkspaceOpenEventSource,
} from '../src/main/app/workspace-open-event-buffer.ts';

test('workspace deep links round-trip paths without losing spaces or unicode', () => {
  const scheme = workspaceProtocolScheme('com.cairnly');
  const workspacePath = '/Users/example/My 工作区';
  const deepLink = buildWorkspaceDeepLink(scheme, workspacePath);

  assert.equal(scheme, 'com.cairnly.desktop');
  assert.equal(parseWorkspaceDeepLink(deepLink, scheme), workspacePath);
  assert.equal(parseWorkspaceDeepLink('https://example.test/', scheme), null);
  assert.equal(parseWorkspaceDeepLink(`${scheme}://other?path=${workspacePath}`, scheme), null);
  assert.equal(parseWorkspaceDeepLink(`${scheme}://open-workspace?path=relative`, scheme), null);
});

test('workspace launch arguments support Explorer flags, URLs, and file-manager URLs', () => {
  const scheme = workspaceProtocolScheme('com.cairnly');
  const deepLink = buildWorkspaceDeepLink(scheme, '/tmp/deep link');

  assert.equal(
    parseWorkspaceOpenRequest(['--open-workspace', 'relative-folder'], '/tmp', scheme),
    '/tmp/relative-folder',
  );
  assert.equal(
    parseWorkspaceOpenRequest([deepLink], '/ignored', scheme),
    '/tmp/deep link',
  );
  assert.equal(
    parseWorkspaceOpenRequest(['file:///tmp/file%20manager'], '/ignored', scheme),
    '/tmp/file manager',
  );
  assert.equal(
    parseWorkspaceOpenRequest(['/Applications/Cairnly.app', '/tmp/folder'], '/ignored', scheme),
    '/tmp/folder',
  );
  assert.equal(parseWorkspaceOpenRequest(['--background'], '/tmp', scheme), null);
});

test('workspace directory resolution canonicalizes folders and rejects files', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'cairnly-workspace-open-'));
  const canonicalFolder = await realpath(folder);
  assert.equal(await resolveWorkspaceDirectory(folder), canonicalFolder);

  const file = join(folder, 'not-a-folder.txt');
  await writeFile(file, 'test');
  await assert.rejects(resolveWorkspaceDirectory(file), /not a directory/);
});

test('early workspace event buffering preserves recognized URLs and file-manager requests', () => {
  const eventSource = new EventEmitter();
  const scheme = workspaceProtocolScheme('com.cairnly');
  const deepLink = buildWorkspaceDeepLink(scheme, '/tmp/workspace');
  const capture = bufferWorkspaceOpenEvents(
    eventSource as unknown as WorkspaceOpenEventSource,
    scheme,
  );
  let recognizedPrevented = false;
  let unrelatedPrevented = false;
  let filePrevented = false;

  eventSource.emit('open-url', { preventDefault: () => { recognizedPrevented = true; } }, deepLink);
  eventSource.emit(
    'open-url',
    { preventDefault: () => { unrelatedPrevented = true; } },
    'https://example.test/',
  );
  eventSource.emit('open-file', { preventDefault: () => { filePrevented = true; } }, '/tmp/folder');

  assert.equal(recognizedPrevented, true);
  assert.equal(unrelatedPrevented, false);
  assert.equal(filePrevented, true);
  assert.deepEqual(capture.stop(), [
    { kind: 'url', value: deepLink },
    { kind: 'file', value: '/tmp/folder' },
  ]);

  eventSource.emit('open-file', { preventDefault() {} }, '/tmp/after-stop');
  assert.deepEqual(capture.stop(), []);
});
