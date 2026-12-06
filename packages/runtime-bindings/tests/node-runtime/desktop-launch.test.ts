import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildWorkspaceDeepLink,
  workspaceProtocolScheme,
} from '../../src/node-runtime/desktop-launch.js';

test('desktop launch contract derives a protocol from the app id and preserves paths', () => {
  const scheme = workspaceProtocolScheme('com.cairnly.beta');
  const url = buildWorkspaceDeepLink(scheme, '/tmp/My 工作区');

  assert.equal(scheme, 'com.cairnly.beta.desktop');
  assert.equal(new URL(url).protocol, 'com.cairnly.beta.desktop:');
  assert.equal(new URL(url).hostname, 'open-workspace');
  assert.equal(new URL(url).searchParams.get('path'), '/tmp/My 工作区');
});

test('desktop launch contract rejects invalid URL schemes', () => {
  assert.throws(
    () => buildWorkspaceDeepLink('not a scheme', '/tmp/workspace'),
    /Invalid workspace URL scheme/,
  );
});
