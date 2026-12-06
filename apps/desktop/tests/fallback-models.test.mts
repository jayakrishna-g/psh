import assert from 'node:assert/strict';
import test from 'node:test';
import { fallbackModelOptions } from '../src/renderer/src/features/settings/lib/fallback-models.ts';

test('fallback choices merge the regular and Incognito catalogs by model ID', () => {
  const models = fallbackModelOptions([
    { llm_id: 'cairnly-coding', display_name: 'Cairnly Coding', runtime_managed: true },
    { llm_id: 'glm-5', display_name: 'Cairnly Data', runtime_managed: true },
  ], [
    { llm_id: 'cairnly-coding', display_name: 'Cairnly Coding', runtime_managed: true },
    { llm_id: 'cairnly-work', display_name: 'Cairnly Work', runtime_managed: true },
  ]);
  assert.deepEqual(models.map((m) => m.llm_id), ['cairnly-coding', 'glm-5', 'cairnly-work']);
});

test('fallback choices preserve distinct IDs with equal names and exclude custom providers', () => {
  const models = fallbackModelOptions([
    { llm_id: 'model-a', display_name: 'Same name', runtime_managed: true },
    { llm_id: 'model-b', display_name: 'Same name', runtime_managed: true },
    { llm_id: 'custom:model', runtime_managed: false },
  ], [{ llm_id: 'model-a', display_name: 'Same name', runtime_managed: true }]);
  assert.deepEqual(models.map((m) => m.llm_id), ['model-a', 'model-b']);
});
