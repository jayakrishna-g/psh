import assert from 'node:assert/strict';
import test from 'node:test';
import { modelDescription } from '../src/renderer/src/features/chat/components/model-description.ts';

test('description follows locale, base language, fallback, then English', () => {
  const model = { description: 'Fallback', description_i18n: { 'zh-CN': '中文', en: 'English', fr: 'Français' } };
  assert.equal(modelDescription(model, 'zh_CN'), '中文');
  assert.equal(modelDescription(model, 'fr-CA'), 'Français');
  assert.equal(modelDescription(model, 'en-US'), 'English');
  assert.equal(modelDescription(model, 'de'), 'Fallback');
  assert.equal(modelDescription({ ...model, description: '' }, 'de'), 'English');
  assert.equal(modelDescription({ description: 'Fallback', description_i18n: { en: ' ' } }, 'en'), 'Fallback');
  assert.equal(modelDescription({}, 'en'), '');
});
