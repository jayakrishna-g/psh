import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const { ComposerBanner, composerBannerRank } = await import('../src/renderer/src/features/chat/components/composer-banner.tsx');
const { connectionBannerTone } = await import('../src/renderer/src/features/spaces/components/SpaceConnectionSurface.tsx');

test('the stack leads with errors and warnings, then activity, then notices', () => {
  assert.equal(composerBannerRank('error'), 0);
  assert.equal(composerBannerRank('warning'), 0);
  assert.equal(composerBannerRank('default', 'urgent'), 0);
  assert.equal(composerBannerRank('default', 'activity'), 1);
  assert.equal(composerBannerRank('default'), 2);
});

test('an error banner interrupts; others are announced politely', () => {
  const error = renderToStaticMarkup(React.createElement(ComposerBanner, { variant: 'error' }, 'Reply failed'));
  assert.match(error, /role="alert"/);
  assert.match(error, /data-variant="error"/);
  assert.match(error, /data-rank="0"/);
  const activity = renderToStaticMarkup(React.createElement(ComposerBanner, { priority: 'activity' }, 'Switching model'));
  assert.match(activity, /role="status"/);
  assert.match(activity, /data-rank="1"/);
});

test('a machine that failed is red, one offline or asking to sign in is amber, one connecting is activity', () => {
  assert.deepEqual(connectionBannerTone('failed'), { variant: 'error', priority: 'urgent' });
  assert.deepEqual(connectionBannerTone('disconnected'), { variant: 'warning', priority: 'urgent' });
  assert.deepEqual(connectionBannerTone('authentication'), { variant: 'warning', priority: 'urgent' });
  assert.deepEqual(connectionBannerTone('connecting'), { variant: 'default', priority: 'activity' });
});
