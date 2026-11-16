import assert from 'node:assert/strict';
import test from 'node:test';

import { parseContextWindowOverride } from '../src/renderer/src/features/settings/lib/context-window.ts';

test('context-window overrides accept only positive safe integer token counts', () => {
  assert.equal(parseContextWindowOverride(' 256000 '), 256_000);
  assert.equal(parseContextWindowOverride('0'), null);
  assert.equal(parseContextWindowOverride('-1'), null);
  assert.equal(parseContextWindowOverride('32k'), null);
  assert.equal(parseContextWindowOverride('1.5'), null);
  assert.equal(parseContextWindowOverride(String(Number.MAX_SAFE_INTEGER + 1)), null);
});
