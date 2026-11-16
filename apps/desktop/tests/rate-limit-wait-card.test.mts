import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RateLimitWaitCard } from '../src/renderer/src/features/chat/components/message-bubble/rate-limit-wait-card.tsx';
import { describeRateLimit, formatCountdown } from '../src/renderer/src/features/chat/lib/rate-limit-format.ts';

const NOW = 1_800_000_000_000;

// The card's copy, as the renderer's chat namespace has it.
const COPY: Record<string, string> = {
  rate_limit_wait_title: 'Rate limited. Continuing in {{time}}',
  rate_limit_wait_soon: 'Rate limit lifting. Continuing…',
  rate_limit_wait_generic: 'The model service is limiting requests.',
  rate_limit_rule_token_limit: 'Token usage over limit',
  rate_limit_rule_concurrency_hard_limit: 'Concurrency over hard limit',
  rate_limit_window_minute: 'per-minute quota',
  rate_limit_window_concurrency: 'concurrency quota',
  rate_limit_unit_tokens: 'tokens',
  rate_limit_unit_concurrent: 'concurrent',
  rate_limit_cache_hit: 'cache hit {{rate}}',
  stop: 'Stop',
};

function t(key: string, options: Record<string, unknown> = {}): string {
  const template = COPY[key] ?? String(options.defaultValue ?? key);
  return template.replace(/\{\{(\w+)\}\}/g, (_, name) => String(options[name]));
}

const perMinute = {
  model: 'deepseek-v4.1-flash', rule: 'token_limit', source: 'baseline', window: 'tokens_per_minute',
  used: 10_600_000, limit: 10_000_000, promptTokens: 1000, cachedTokens: 984, cooldownUntil: NOW + 42_000,
};
const concurrency = {
  model: 'glm-5.3', rule: 'concurrency_hard_limit', source: null, window: null,
  used: 12, limit: 10, promptTokens: null, cachedTokens: null, cooldownUntil: NOW + 3_000,
};

test('the card counts down to the moment the turn continues and names each limit', () => {
  const html = renderToStaticMarkup(React.createElement(RateLimitWaitCard, {
    rateLimit: { resumeAt: NOW + 42_000, limits: [perMinute, concurrency] }, t, now: NOW, onStop: () => {},
  }));
  assert.match(html, /role="status"/);
  assert.ok(html.includes('Rate limited. Continuing in 0:42'));
  const first = html.indexOf('glm-5.3 · Concurrency over hard limit · concurrency quota · 12 / 10 concurrent');
  const second = html.indexOf('deepseek-v4.1-flash · Token usage over limit · per-minute quota · 10.6M / 10M tokens · cache hit 98%');
  assert.ok(first >= 0 && second > first, 'limits read soonest-lifting first');
  assert.match(html, />Stop<\/button>/);
});

test('without limit details the card still says the task will continue', () => {
  const html = renderToStaticMarkup(React.createElement(RateLimitWaitCard, {
    rateLimit: { resumeAt: NOW + 3_600_000 + 5_000, limits: [] }, t, now: NOW,
  }));
  assert.ok(html.includes('Continuing in 1:00:05'));
  assert.ok(html.includes('The model service is limiting requests.'));
  assert.doesNotMatch(html, /<button/);
});

test('past the resume time the card says the turn is continuing', () => {
  const html = renderToStaticMarkup(React.createElement(RateLimitWaitCard, {
    rateLimit: { resumeAt: NOW - 1, limits: [perMinute] }, t, now: NOW,
  }));
  assert.ok(html.includes('Rate limit lifting. Continuing…'));
});

test('countdowns and limit lines read the way the provider reports them', () => {
  assert.equal(formatCountdown(0), '0:00');
  assert.equal(formatCountdown(59_001), '1:00');
  assert.equal(formatCountdown(7_384_000), '2:03:04');
  assert.equal(
    describeRateLimit({ ...perMinute, window: 'tokens_per_week', model: '', promptTokens: null }, t),
    'Token usage over limit · tokens_per_week · 10.6M / 10M tokens',
  );
});
