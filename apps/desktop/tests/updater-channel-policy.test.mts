import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError } from 'builder-util-runtime';
import { GitHubProvider } from 'electron-updater/out/providers/GitHubProvider.js';

import { applyUpdaterChannelPolicy } from '../src/main/updater/channel-policy.ts';

test('updater channel configuration reverses the channel setter downgrade side effect', () => {
  let configuredChannel: string | null = null;
  const updater = {
    allowDowngrade: false,
    allowPrerelease: false,
    get channel() { return configuredChannel; },
    set channel(value: string | null) {
      configuredChannel = value;
      this.allowDowngrade = true;
    },
  };

  applyUpdaterChannelPolicy(updater, 'beta');

  assert.equal(updater.channel, 'beta');
  assert.equal(updater.allowPrerelease, true);
  assert.equal(updater.allowDowngrade, false);
});

test('stable policy rejects downgrades and prereleases', () => {
  const updater = {
    channel: null as string | null,
    allowDowngrade: true,
    allowPrerelease: true,
  };

  applyUpdaterChannelPolicy(updater, 'latest');

  assert.equal(updater.channel, 'latest');
  assert.equal(updater.allowPrerelease, false);
  assert.equal(updater.allowDowngrade, false);
});

test('nightly policy reads its own repository\'s latest release and still rejects downgrades', () => {
  // Nightly publishes ordinary GitHub releases in its own repository; its
  // `-beta.N` tags would never match the `nightly` channel through the
  // prerelease lookup, so it must not opt into prereleases.
  const updater = {
    channel: null as string | null,
    allowDowngrade: true,
    allowPrerelease: true,
  };

  applyUpdaterChannelPolicy(updater, 'nightly');

  assert.equal(updater.channel, 'nightly');
  assert.equal(updater.allowPrerelease, false);
  assert.equal(updater.allowDowngrade, false);
});

// electron-updater's own GitHub Releases provider, fed a fake repository, so
// these tests check which release each channel would actually install.
type FakeRelease = { tag: string; prerelease: boolean; channelFiles: Record<string, string> };

function fakeGitHubRepository(releases: FakeRelease[]) {
  const requested: string[] = [];
  const atom = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    ...releases.map((release) => [
      '<entry>',
      `<link rel="alternate" type="text/html" href="https://github.com/example-org/cairnly/releases/tag/${release.tag}"/>`,
      `<title>${release.tag}</title>`,
      '<content>notes</content>',
      '</entry>',
    ].join('')),
    '</feed>',
  ].join('\n');
  const executor = {
    async request(options: { path?: string }) {
      const path = String(options.path);
      requested.push(path);
      if (path.endsWith('/releases.atom')) return atom;
      if (path.endsWith('/releases/latest')) {
        const latest = releases.find((release) => !release.prerelease);
        return latest ? JSON.stringify({ tag_name: latest.tag }) : null;
      }
      const match = /\/releases\/download\/([^/]+)\/([^/]+)$/.exec(path);
      const release = releases.find((candidate) => candidate.tag === match?.[1]);
      const body = match && release?.channelFiles[match[2]];
      if (body) return body;
      throw new HttpError(404);
    },
  };
  return { executor, requested };
}

async function latestFor(channel: 'latest' | 'beta' | 'nightly', currentVersion: string, releases: FakeRelease[]) {
  const updater = { channel: null as string | null, allowDowngrade: true, allowPrerelease: false, currentVersion, fullChangelog: false };
  applyUpdaterChannelPolicy(updater, channel);
  const repo = fakeGitHubRepository(releases);
  const provider = new GitHubProvider(
    { provider: 'github', owner: 'example-org', repo: 'cairnly' },
    updater as never,
    { executor: repo.executor as never, platform: 'win32', isUseMultipleRangeRequest: false },
  );
  return { info: await provider.getLatestVersion(), requested: repo.requested };
}

const channelYml = (version: string) => `version: ${version}\npath: Cairnly-${version}.exe\nsha512: abc\nfiles:\n  - url: Cairnly-${version}.exe\n    sha512: abc\n    size: 1\n`;

test('stable installs read the newest ordinary GitHub release and latest.yml', async () => {
  const { info, requested } = await latestFor('latest', '26.700.0', [
    { tag: 'v26.710.0-beta.1', prerelease: true, channelFiles: { 'beta.yml': channelYml('26.710.0-beta.1') } },
    { tag: 'v26.703.0', prerelease: false, channelFiles: { 'latest.yml': channelYml('26.703.0') } },
  ]);

  assert.equal(info.version, '26.703.0');
  assert.ok(requested.some((path) => path.endsWith('/releases/download/v26.703.0/latest.yml')));
});

test('beta installs find GitHub prereleases and read beta.yml', async () => {
  const { info, requested } = await latestFor('beta', '26.703.0-beta.1', [
    { tag: 'v26.703.0-beta.4', prerelease: true, channelFiles: { 'beta.yml': channelYml('26.703.0-beta.4') } },
    { tag: 'v26.703.0-beta.3', prerelease: true, channelFiles: { 'beta.yml': channelYml('26.703.0-beta.3') } },
  ]);

  assert.equal(info.version, '26.703.0-beta.4');
  assert.ok(requested.some((path) => path.endsWith('/releases/download/v26.703.0-beta.4/beta.yml')));
});

test('nightly installs read their repository\'s latest release despite -beta.N tags', async () => {
  const { info, requested } = await latestFor('nightly', '26.703.0-beta.7', [
    { tag: 'v26.703.0-beta.9', prerelease: false, channelFiles: { 'nightly.yml': channelYml('26.703.0-beta.9') } },
  ]);

  assert.equal(info.version, '26.703.0-beta.9');
  assert.ok(requested.some((path) => path.endsWith('/releases/download/v26.703.0-beta.9/nightly.yml')));
});
