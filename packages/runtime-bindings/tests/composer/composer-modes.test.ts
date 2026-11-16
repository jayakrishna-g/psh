import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_RUNTIME_MODE_ID,
  DEFAULT_RUNTIME_MODE_LABEL,
  builtInRuntimeModeOptions,
  labelForRuntimeMode,
  normalizeRuntimeModeId,
} from '../../src/composer/composer-modes.js';

test('normalizeRuntimeModeId treats legacy auto and unset values as the default edit mode', () => {
  assert.equal(normalizeRuntimeModeId(null), DEFAULT_RUNTIME_MODE_ID);
  assert.equal(normalizeRuntimeModeId(undefined), DEFAULT_RUNTIME_MODE_ID);
  assert.equal(normalizeRuntimeModeId(''), DEFAULT_RUNTIME_MODE_ID);
  assert.equal(normalizeRuntimeModeId('auto'), DEFAULT_RUNTIME_MODE_ID);
  assert.equal(normalizeRuntimeModeId(' plan '), 'plan');
});

test('labelForRuntimeMode returns shared built-in mode labels', () => {
  assert.equal(labelForRuntimeMode(null), DEFAULT_RUNTIME_MODE_LABEL);
  assert.equal(labelForRuntimeMode('auto'), DEFAULT_RUNTIME_MODE_LABEL);
  assert.equal(labelForRuntimeMode('edit'), DEFAULT_RUNTIME_MODE_LABEL);
  assert.equal(labelForRuntimeMode('plan'), 'Plan');
  assert.equal(labelForRuntimeMode('dangerous-edit'), 'Bypass Permission');
  assert.equal(labelForRuntimeMode('builder', 'Builder Mode'), 'Builder Mode');
});

test('builtInRuntimeModeOptions preserves composer select order', () => {
  assert.deepEqual(builtInRuntimeModeOptions(), [
    { id: 'edit', label: 'Ask Permission' },
    { id: 'plan', label: 'Plan' },
    { id: 'dangerous-edit', label: 'Bypass Permission' },
  ]);
});
