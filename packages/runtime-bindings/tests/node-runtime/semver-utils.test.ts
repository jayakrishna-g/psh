import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compareSemverLikeVersions,
  isSemverLikeGte,
  normalizeSemverLikeVersion,
} from '../../src/node-runtime/semver-utils.js';

test('normalizeSemverLikeVersion handles stable, beta, and PEP 440 beta shorthand', () => {
  assert.equal(normalizeSemverLikeVersion('v26.605.0'), '26.605.0');
  assert.equal(normalizeSemverLikeVersion('26.605.0-beta.1'), '26.605.0-beta.1');
  assert.equal(normalizeSemverLikeVersion('26.605.0b2'), '26.605.0-beta.2');
  assert.equal(normalizeSemverLikeVersion('runtime 26.605'), '26.605.0');
});

test('compareSemverLikeVersions orders beta versions below their stable release', () => {
  assert.equal(compareSemverLikeVersions('26.605.0-beta.1', '26.605.0'), -1);
  assert.equal(compareSemverLikeVersions('26.605.0', '26.605.0-beta.1'), 1);
  assert.equal(compareSemverLikeVersions('26.605.0-beta.2', '26.605.0-beta.1'), 1);
  assert.equal(compareSemverLikeVersions('26.605.1', '26.605.0'), 1);
});

test('isSemverLikeGte compares normalized beta and stable versions', () => {
  assert.equal(isSemverLikeGte('26.605.0b2', '26.605.0-beta.1'), true);
  assert.equal(isSemverLikeGte('26.605.0-beta.1', '26.605.0'), false);
  assert.equal(isSemverLikeGte('26.605.0', '26.605.0-beta.1'), true);
});
