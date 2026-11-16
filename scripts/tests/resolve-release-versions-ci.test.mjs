import assert from 'node:assert/strict';
import test from 'node:test';

import {
  normalizeBetaNumber,
  resolveReleaseVersions,
} from '../resolve-release-versions.mjs';

test('release version resolver can use a CI build id as the beta version tag', () => {
  const resolved = resolveReleaseVersions({
    betaNumber: '9876',
    channel: 'beta',
    currentVersion: '26.515.0-beta.2',
    releaseDate: '2026-05-13',
  });

  assert.equal(resolved.version, '26.515.0-beta.9876');
  assert.equal(resolved.betaNumber, 9876);
  assert.equal(resolved.pythonNormalizedVersion, '26.515.0b9876');
  assert.equal(resolved.runtimeVersion, '26.515.0-beta.9876');
  assert.equal(resolved.gitTag, 'v26.515.0-beta.9876');
  assert.equal(normalizeBetaNumber('9876'), 9876);
  assert.throws(
    () => resolveReleaseVersions({
      betaNumber: '9876',
      channel: 'stable',
      currentVersion: '0.1.20',
      releaseDate: '2026-05-15',
    }),
    /betaNumber can only be used for beta release versions/,
  );
  assert.throws(
    () => resolveReleaseVersions({
      betaNumber: 'build-9876',
      channel: 'beta',
      currentVersion: '0.1.20',
      releaseDate: '2026-05-13',
    }),
    /betaNumber must be a positive integer/,
  );
});
