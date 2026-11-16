import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInstance } from 'i18next';
import { initReactI18next } from 'react-i18next';

const { UsageHeatmap } = await import('../src/renderer/src/features/profile/components/usage-heatmap.tsx');

const profile = JSON.parse(readFileSync(new URL('../../../packages/localization/renderer/en/profile.json', import.meta.url), 'utf8'));
await createInstance().use(initReactI18next).init({ lng: 'en', resources: { en: { profile } } });

function render(props: Partial<Parameters<typeof UsageHeatmap>[0]> = {}) {
  return renderToStaticMarkup(React.createElement(UsageHeatmap, {
    days: [
      { date: '2025-12-30', totalTokens: 400 },
      { date: '2026-03-02', totalTokens: 1_500_000 },
      { date: '2026-03-03', totalTokens: 500_000 },
    ],
    title: 'Daily tokens',
    subtitle: 'Over the last year',
    emptyLabel: 'Nothing yet',
    ...props,
  }));
}

test('the newest year with usage is shown, with its own total', () => {
  const html = render();
  assert.ok(html.includes('Daily tokens'));
  assert.ok(html.includes('2026 · 2M tokens'));
  assert.ok(html.includes('aria-label="1.5M tokens on 2026-03-02"'));
  assert.ok(html.includes('aria-label="0 tokens on 2026-03-04"'));
  assert.doesNotMatch(html, /2025-12-30/, 'one calendar year at a time');
});

test('a day can say more about itself, and idle days stay plain', () => {
  const html = render({ describeDay: (date) => (date === '2026-03-02' ? 'glm-5.3 1M, deepseek 500K' : null) });
  assert.ok(html.includes('aria-label="1.5M tokens on 2026-03-02 · glm-5.3 1M, deepseek 500K"'));
  assert.ok(html.includes('aria-label="500K tokens on 2026-03-03"'));
});

test('days before the data begins read as not recorded, not as idle', () => {
  const tracked = render({ since: '2026-02-01' });
  assert.ok(tracked.includes('aria-label="2026-01-31 (not recorded)"'));
  assert.ok(tracked.includes('aria-label="0 tokens on 2026-02-01"'));
  assert.ok(tracked.includes('Not recorded'));

  const untracked = render();
  assert.ok(untracked.includes('aria-label="0 tokens on 2026-01-31"'));
  assert.doesNotMatch(untracked, /not recorded|Not recorded/);
});

test('no usage at all says so', () => {
  const html = render({ days: [] });
  assert.ok(html.includes('Nothing yet'));
  assert.doesNotMatch(html, /tokens on/);
});
