import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeComposerPreferences } from '../../src/runtime-api/api.js';
import { buildNextComposerPreferences } from '../../src/composer/composer-preferences.js';

test('older composer preferences select Cairnly by default', () => {
  assert.equal(normalizeComposerPreferences(null).harness_id, 'cairnly');
  assert.equal(normalizeComposerPreferences({ mode: 'edit', llm_id: 'existing' }).harness_id, 'cairnly');
});

test('the harness survives API normalization and later unrelated preference patches', () => {
  const preferences = normalizeComposerPreferences({ harness_id: 'qoder', mode: 'edit' });
  assert.equal(preferences.harness_id, 'qoder');
  assert.equal(buildNextComposerPreferences(preferences, { llm_id: 'retained-model' }).harness_id, 'qoder');
  assert.equal(buildNextComposerPreferences(preferences, { harness_id: 'cairnly' }).harness_id, 'cairnly');
});

test('other configured harness identifiers use the same preference contract', () => {
  assert.equal(normalizeComposerPreferences({ harness_id: 'example-agent' }).harness_id, 'example-agent');
});

test('a harness setting survives normalization and unrelated patches', () => {
  const preferences = normalizeComposerPreferences({ harness_id: 'qoder', harness_options: { model: 'deep', bad: 3 } as never });
  assert.deepEqual(preferences.harness_options, { model: 'deep' });
  const next = buildNextComposerPreferences(preferences, { llm_id: null });
  assert.deepEqual(next.harness_options, { model: 'deep' });
  assert.deepEqual(
    buildNextComposerPreferences(next, { harness_options: { model: 'fast' } }).harness_options,
    { model: 'fast' },
  );
});
