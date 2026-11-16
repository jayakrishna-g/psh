import assert from 'node:assert/strict';
import test from 'node:test';
import { imageAssistanceChoices } from '../src/renderer/src/features/settings/lib/image-assistance.ts';

test('image assistance choices exclude disabled, incognito, text-only and current models', () => {
  const providers = [
    { id: 'local', display_name: 'Local', enabled: true, models: [
      { llm_id: 'text', supports_image_input: false },
      { llm_id: 'vision', display_name: 'Vision', supports_image_input: true },
      { llm_id: 'self', supports_image_input: true },
      { llm_id: 'disabled-model', supports_image_input: true, enabled: false },
    ] },
    { id: 'disabled', enabled: false, models: [{ llm_id: 'disabled-provider', supports_image_input: true }] },
    { id: 'incognito', enabled: true, incognito: true, models: [{ llm_id: 'incognito-vision', supports_image_input: true }] },
  ];
  assert.deepEqual(imageAssistanceChoices(providers, 'self'), [{ id: 'vision', label: 'Local · Vision' }]);
});
