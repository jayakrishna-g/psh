import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('model capability controls are localized', () => {
  for (const locale of ['en', 'zh-CN']) {
    const translations = JSON.parse(
      readFileSync(resolve(desktopRoot, `../../packages/localization/renderer/${locale}/settings.json`), 'utf8'),
    ) as Record<string, string>;

    assert.ok(translations.llm_capabilities_edit_title);
    assert.ok(translations.llm_visual_supports);
    assert.ok(translations.llm_visual_supports_hint);
    assert.ok(translations.llm_multiple_system_messages);
    assert.ok(translations.llm_multiple_system_messages_hint);
    assert.ok(translations.llm_capabilities_save);
    assert.ok(translations.llm_toast_capabilities_updated);
  }
});
