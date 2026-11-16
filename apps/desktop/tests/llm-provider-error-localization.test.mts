/**
 * LLM provider failures must render in the user's language.
 *
 * The runtime sends a stable `code` plus structured context; the renderer turns
 * that back into a sentence via the `errors` namespace. These tests guard the
 * three things that silently break that chain: a code with no translation key,
 * a key present in English but missing in Chinese, and placeholders that drift
 * between the two locales.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

function source(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

function locale(name: 'en' | 'zh-CN'): Record<string, string> {
  return JSON.parse(source(`../../../packages/localization/renderer/${name}/errors.json`));
}

/** Codes the runtime can attach to an LLM provider failure. */
const RUNTIME_ERROR_CODES = [
  'provider_base_url_required',
  'provider_api_key_required',
  'upstream_unauthorized',
  'upstream_forbidden',
  'upstream_not_found',
  'upstream_rate_limited',
  'upstream_unavailable',
  'upstream_error',
  'upstream_timeout',
  'upstream_unreachable',
  'upstream_invalid_url',
  'upstream_invalid_response',
];

const placeholders = (value: string): Set<string> =>
  new Set([...value.matchAll(/{{\s*(\w+)\s*}}/g)].map((match) => match[1]));

test('every runtime error code has copy in both locales', () => {
  const en = locale('en');
  const zh = locale('zh-CN');

  for (const code of RUNTIME_ERROR_CODES) {
    const key = `llm_error_${code}`;
    assert.equal(typeof en[key], 'string', `missing en copy for ${key}`);
    assert.equal(typeof zh[key], 'string', `missing zh-CN copy for ${key}`);
    assert.ok(en[key].length > 0, `empty en copy for ${key}`);
    assert.ok(zh[key].length > 0, `empty zh-CN copy for ${key}`);
  }

  assert.equal(typeof en.llm_error_provider_said, 'string');
  assert.equal(typeof zh.llm_error_provider_said, 'string');
});

test('errors namespace has identical keys in both locales', () => {
  const en = Object.keys(locale('en')).sort();
  const zh = Object.keys(locale('zh-CN')).sort();

  assert.deepEqual(zh, en);
});

test('interpolation placeholders match across locales', () => {
  const en = locale('en');
  const zh = locale('zh-CN');

  for (const key of Object.keys(en)) {
    assert.deepEqual(
      [...placeholders(zh[key])].sort(),
      [...placeholders(en[key])].sort(),
      `placeholders differ for ${key}`,
    );
  }
});

test('Chinese copy is actually translated, not copied English', () => {
  const en = locale('en');
  const zh = locale('zh-CN');

  for (const code of RUNTIME_ERROR_CODES) {
    const key = `llm_error_${code}`;
    assert.notEqual(zh[key], en[key], `${key} was not translated`);
    assert.match(zh[key], /[一-鿿]/, `${key} has no Chinese characters`);
  }
});

test('status-bearing copy interpolates the upstream status in both locales', () => {
  const en = locale('en');
  const zh = locale('zh-CN');
  const withStatus = [
    'upstream_unauthorized',
    'upstream_forbidden',
    'upstream_not_found',
    'upstream_rate_limited',
    'upstream_unavailable',
    'upstream_error',
  ];

  for (const code of withStatus) {
    const key = `llm_error_${code}`;
    assert.ok(placeholders(en[key]).has('status'), `en ${key} lacks {{status}}`);
    assert.ok(placeholders(zh[key]).has('status'), `zh-CN ${key} lacks {{status}}`);
  }
});
