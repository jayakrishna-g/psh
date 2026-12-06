import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  gitLabAuthHeaders,
  parsePackagedUpdateConfig,
  readPackagedUpdateConfig,
} from '../src/main/updater/auth.ts';

test('parsePackagedUpdateConfig reads the GitHub Releases feed a release build packages', () => {
  const config = parsePackagedUpdateConfig([
    'provider: github',
    'owner: "example-org"',
    'repo: "cairnly-beta"',
    'channel: "beta"',
    'updaterCacheDirName: "CairnlyBeta-updater"',
    '',
  ].join('\n'));

  assert.deepEqual(config, {
    provider: 'github',
    owner: 'example-org',
    repo: 'cairnly-beta',
    channel: 'beta',
  });
});

test('parsePackagedUpdateConfig still reads legacy GitLab package fields', () => {
  const config = parsePackagedUpdateConfig(`
provider: gitlab
host: gitlab.example.test
projectId: "group/project"
token: "secret-token"
channel: latest
`);

  assert.deepEqual(config, {
    provider: 'gitlab',
    host: 'gitlab.example.test',
    projectId: 'group/project',
    token: 'secret-token',
    channel: 'latest',
  });
});

test('readPackagedUpdateConfig returns null when the app was not packaged with one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-no-update-config-'));
  try {
    assert.equal(await readPackagedUpdateConfig(join(dir, 'app-update.yml')), null);
    writeFileSync(join(dir, 'app-update.yml'), 'provider: github\nchannel: nightly\n');
    assert.deepEqual(await readPackagedUpdateConfig(join(dir, 'app-update.yml')), {
      provider: 'github',
      channel: 'nightly',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gitLabAuthHeaders uses private token header by default', () => {
  assert.deepEqual(gitLabAuthHeaders('secret-token'), {
    'PRIVATE-TOKEN': 'secret-token',
  });
});

test('gitLabAuthHeaders preserves bearer tokens as authorization', () => {
  assert.deepEqual(gitLabAuthHeaders('Bearer secret-token'), {
    authorization: 'Bearer secret-token',
  });
});
