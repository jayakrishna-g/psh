import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

function source(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

test('Advanced settings offer the selected Runtime’s compression and delta switches in every language', () => {
  for (const locale of ['en', 'zh-CN']) {
    const strings = JSON.parse(source(`../../../packages/localization/renderer/${locale}/settings.json`)) as Record<string, string>;
    for (const key of ['request_compression', 'request_compression_desc', 'request_compression_error',
      'request_compression_reload', 'request_delta', 'request_delta_desc']) {
      assert.ok(strings[key]?.trim(), `${locale} settings are missing ${key}`);
    }
  }
});
