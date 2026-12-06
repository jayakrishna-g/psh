/**
 * Electron binary mirror configuration.
 *
 * Electron's postinstall and electron-builder pull binaries from GitHub
 * releases by default. `releaseEnv` leaves that alone unless a runner opts
 * into a mirror, and then forwards it under the names both tools read.
 *
 * Kept out of release.test.mjs so it runs without that file's ajv dependency.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { releaseEnv } from '../release.mjs';

const MANAGED = [
  'ELECTRON_MIRROR',
  'ELECTRON_BUILDER_BINARIES_MIRROR',
  'PSH_ELECTRON_MIRROR',
  'PSH_ELECTRON_BUILDER_BINARIES_MIRROR',
];

/** Run `fn` with only the given mirror vars present in process.env. */
function withEnv(overrides, fn) {
  const saved = new Map(MANAGED.map((key) => [key, process.env[key]]));
  for (const key of MANAGED) delete process.env[key];
  Object.assign(process.env, overrides);
  try {
    return fn();
  } finally {
    for (const key of MANAGED) delete process.env[key];
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
  }
}

test('a runner that injects nothing uses the Electron defaults', () => {
  const env = withEnv({}, () => releaseEnv('beta'));

  assert.equal(env.ELECTRON_MIRROR, undefined);
  assert.equal(env.ELECTRON_BUILDER_BINARIES_MIRROR, undefined);
});

test('a runner that sets its own mirror keeps it', () => {
  const env = withEnv(
    {
      ELECTRON_MIRROR: 'https://internal.example/electron/',
      ELECTRON_BUILDER_BINARIES_MIRROR: 'https://internal.example/builder/',
    },
    () => releaseEnv('beta'),
  );

  assert.equal(env.ELECTRON_MIRROR, 'https://internal.example/electron/');
  assert.equal(env.ELECTRON_BUILDER_BINARIES_MIRROR, 'https://internal.example/builder/');
});

test('PSH_-prefixed overrides win over a plain one', () => {
  const env = withEnv(
    {
      PSH_ELECTRON_MIRROR: 'https://psh.example/electron/',
      ELECTRON_MIRROR: 'https://internal.example/electron/',
      PSH_ELECTRON_BUILDER_BINARIES_MIRROR: 'https://psh.example/builder/',
      ELECTRON_BUILDER_BINARIES_MIRROR: 'https://internal.example/builder/',
    },
    () => releaseEnv('beta'),
  );

  assert.equal(env.ELECTRON_MIRROR, 'https://psh.example/electron/');
  assert.equal(env.ELECTRON_BUILDER_BINARIES_MIRROR, 'https://psh.example/builder/');
});
