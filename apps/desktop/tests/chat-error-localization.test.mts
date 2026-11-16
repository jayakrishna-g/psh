/**
 * Chat turn failures must render in the user's language.
 *
 * The companion of llm-provider-error-localization.test.mts, for the other
 * half of the LLM surface: that one covers adding a provider, this one covers
 * a turn failing. The runtime sends a stable `code` plus the provider's own
 * wording; the renderer turns that into a sentence via the `errors` namespace.
 *
 * These tests guard what silently breaks that chain: a code the runtime emits
 * with no translation key, a key present in English but missing in Chinese,
 * placeholders drifting between locales, and — specific to this surface — copy
 * for a platform-managed model telling the user to go fix a setting that only
 * exists for their own providers.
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

const humanizer = source('../../runtime/local_runtime/error_messages.py');

/**
 * Codes the runtime attaches to a chat failure. Kept in step with
 * local_runtime/error_messages.py — the test below fails if that file grows a
 * code this list does not have.
 */
const CHAT_ERROR_CODES = [
  'invalid_request_error',
  'context_length_exceeded',
  'unsupported_parameter',
  'content_policy_violation',
  'guardrail_blocked',
  'image_fetch_error',
  'model_no_image_support',
  'authentication_error',
  'permission_error',
  'model_not_found',
  'model_config_error',
  'budget_exceeded',
  'session_unauthorized',
  'identity_required',
  'model_access_denied',
  'model_access_revoked',
  'model_access_pending',
  'model_access_unavailable',
  'authentication_error_user',
  'permission_error_user',
  'model_not_found_user',
  'connection_error_user',
  'model_config_error_user',
  'rate_limit_error',
  'timeout',
  'connection_error',
  'service_unavailable',
  'upstream_internal_error',
  'bad_gateway',
  'upstream_error',
  'mid_stream_failure',
  'invalid_model_output',
  'proxy_error',
  'http_rejected',
  'tool_prefix_conflict',
  'service_unreachable',
];

/** Codes for models the user did not configure and cannot repair themselves. */
const PLATFORM_MANAGED_CODES = [
  'authentication_error',
  'permission_error',
  'model_not_found',
  'model_config_error',
  'connection_error',
  'budget_exceeded',
  'identity_required',
  'model_access_denied',
  'model_access_revoked',
  'model_access_pending',
  'model_access_unavailable',
];

const placeholders = (value: string): Set<string> =>
  new Set([...value.matchAll(/{{\s*(\w+)\s*}}/g)].map((match) => match[1]));

test('every chat error code has copy in both locales', () => {
  const en = locale('en');
  const zh = locale('zh-CN');

  for (const code of CHAT_ERROR_CODES) {
    const key = `chat_error_${code}`;
    assert.equal(typeof en[key], 'string', `missing en copy for ${key}`);
    assert.equal(typeof zh[key], 'string', `missing zh-CN copy for ${key}`);
    assert.ok(en[key].length > 0, `empty en copy for ${key}`);
    assert.ok(zh[key].length > 0, `empty zh-CN copy for ${key}`);
  }

  assert.equal(typeof en.chat_error_provider_said, 'string');
  assert.equal(typeof zh.chat_error_provider_said, 'string');
});

test('Chinese chat copy is actually translated, not copied English', () => {
  const en = locale('en');
  const zh = locale('zh-CN');

  for (const code of CHAT_ERROR_CODES) {
    const key = `chat_error_${code}`;
    assert.notEqual(zh[key], en[key], `${key} was not translated`);
    assert.match(zh[key], /[一-鿿]/, `${key} has no Chinese characters`);
  }
});

test('detail-bearing copy interpolates {{detail}} in both locales', () => {
  const en = locale('en');
  const zh = locale('zh-CN');

  for (const key of ['chat_error_tool_prefix_conflict', 'chat_error_provider_said']) {
    assert.ok(placeholders(en[key]).has('detail'), `en ${key} lacks {{detail}}`);
    assert.ok(placeholders(zh[key]).has('detail'), `zh-CN ${key} lacks {{detail}}`);
  }
});

test('the runtime emits exactly the codes the renderer knows', () => {
  // Codes the humanizer can put on the wire, read back out of its own tables.
  const emitted = new Set<string>();
  for (const match of humanizer.matchAll(/^\s{4}"([a-z_]+)":/gm)) emitted.add(match[1]);
  for (const match of humanizer.matchAll(/return HumanizedError\(\s*[^,]+,\s*"([a-z_]+)"/g)) {
    emitted.add(match[1]);
  }
  for (const match of humanizer.matchAll(/code="([a-z_]+)"/g)) emitted.add(match[1]);
  for (const match of humanizer.matchAll(/^\s+"([a-z_]+)",\n\s+"The/gm)) emitted.add(match[1]);

  const known = new Set(CHAT_ERROR_CODES);
  // `_user` variants are composed at runtime as `${type}_user`; their base
  // types are already in the table above.
  const missing = [...emitted].filter(
    (code) => !known.has(code) && !known.has(`${code}_user`),
  );

  assert.deepEqual(missing, [], `runtime emits codes with no renderer key: ${missing}`);
});

test('platform-managed copy never points at a setting the user lacks', () => {
  const en = locale('en');
  const zh = locale('zh-CN');
  // A marketplace/gateway model has no key or Base URL the user can edit.
  const forbiddenEn = [/api key/i, /base url/i, /settings/i, /check your connection/i];
  const forbiddenZh = [/API Key/i, /Base URL/i, /设置/];

  for (const code of PLATFORM_MANAGED_CODES) {
    const key = `chat_error_${code}`;
    for (const pattern of forbiddenEn) {
      assert.doesNotMatch(en[key], pattern, `en ${key} points at a setting the user lacks`);
    }
    for (const pattern of forbiddenZh) {
      assert.doesNotMatch(zh[key], pattern, `zh-CN ${key} points at a setting the user lacks`);
    }
  }
});

test('user-configured copy does point at the setting they own', () => {
  const en = locale('en');
  const zh = locale('zh-CN');

  for (const code of ['authentication_error_user', 'model_not_found_user', 'connection_error_user']) {
    const key = `chat_error_${code}`;
    assert.match(en[key], /API key|Base URL|Settings/i, `en ${key} gives the user nothing to act on`);
    assert.match(zh[key], /API Key|Base URL|设置/, `zh-CN ${key} gives the user nothing to act on`);
  }
});
