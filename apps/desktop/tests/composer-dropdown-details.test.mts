import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function source(path: string): string {
  return readFileSync(resolve(desktopRoot, path), 'utf8');
}

test('composer dropdown copy is complete in English and Chinese', () => {
  const english = JSON.parse(source('../../packages/localization/renderer/en/chat.json')) as Record<string, string>;
  const chinese = JSON.parse(source('../../packages/localization/renderer/zh-CN/chat.json')) as Record<string, string>;
  const keys = [
    'composer_mode_ask_permission_description',
    'composer_mode_plan_description',
    'composer_mode_bypass_permission_description',
    'composer_thinking_minimal_description',
    'composer_thinking_low_description',
    'composer_thinking_medium_description',
    'composer_thinking_high_description',
    'composer_thinking_xhigh_description',
    'composer_thinking_max_description',
    'composer_thinking_custom_description',
    'composer_effort',
    'composer_effort_faster',
    'composer_effort_smarter',
    'model_context_unknown',
    'model_multimodal',
    'model_text_only',
    'model_modality_unknown',
    'model_details',
    'model_select_to_configure',
    'model_reasoning_unavailable',
    'scratchpad_local_file_description',
    'scratchpad_local_folder_description',
  ];

  for (const key of keys) {
    assert.ok(english[key], `missing English translation: ${key}`);
    assert.ok(chinese[key], `missing Chinese translation: ${key}`);
  }
});

test('permission mode labels read as actions, not jargon', () => {
  const en = JSON.parse(source('../../packages/localization/renderer/en/chat.json')) as Record<string, string>;

  // "Auto" named the mechanism (a review model decides) instead of what the
  // user gets, and "Ask Permission" asked for something the user already owns.
  // Both now read as the outcome the user picks.
  assert.equal(en.composer_mode_auto, 'Approve for me');
  assert.equal(en.composer_mode_ask_permission, 'Ask for approval');
});

test('permission mode descriptions stay to one concise line', () => {
  const en = JSON.parse(source('../../packages/localization/renderer/en/chat.json')) as Record<string, string>;
  const zh = JSON.parse(source('../../packages/localization/renderer/zh-CN/chat.json')) as Record<string, string>;

  // The dropdown shows label + description stacked in an 80px-wide list; a
  // two-sentence paragraph wraps to four lines and pushes the other options
  // out of view. One clause each: what it does, what still comes to you.
  for (const [locale, strings] of [['en', en], ['zh-CN', zh]] as const) {
    const descs = [
      strings.composer_mode_ask_permission_description,
      strings.composer_mode_plan_description,
      strings.composer_mode_bypass_permission_description,
      strings.auto_mode_description,
    ];
    for (const [i, d] of descs.entries()) {
      assert.ok(d, `${locale}: description ${i} missing`);
      // ~60 chars reads as one line; the old auto copy was 180.
      assert.ok(d.length <= 60, `${locale} description ${i} too long (${d.length}): ${d}`);
      // One sentence — no full stop mid-string followed by more prose.
      const sentences = locale === 'en' ? d.split(/[.!?]\s+/).filter(Boolean) : d.split(/[。！？]\s*/).filter(Boolean);
      assert.equal(sentences.length, 1, `${locale} description ${i} is not one sentence: ${d}`);
    }
  }
});
