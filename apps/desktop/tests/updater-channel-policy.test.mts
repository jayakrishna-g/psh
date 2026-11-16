import assert from 'node:assert/strict';
import test from 'node:test';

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

test('nightly policy reads its own prerelease feed and still rejects downgrades', () => {
  const updater = {
    channel: null as string | null,
    allowDowngrade: true,
    allowPrerelease: false,
  };

  applyUpdaterChannelPolicy(updater, 'nightly');

  assert.equal(updater.channel, 'nightly');
  assert.equal(updater.allowPrerelease, true);
  assert.equal(updater.allowDowngrade, false);
});
