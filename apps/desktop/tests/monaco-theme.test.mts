import assert from 'node:assert/strict';
import test from 'node:test';

import { cssColorToHex } from '../src/renderer/src/features/files/lib/monaco-theme.ts';

test('computed colours become Monaco hex colours, whatever format the browser reports', () => {
  assert.equal(cssColorToHex('rgb(13, 17, 23)'), '#0d1117');
  assert.equal(cssColorToHex('rgba(255, 255, 255, 0.5)'), '#ffffff');
  assert.equal(cssColorToHex('color(srgb 1 0.5 0)'), '#ff8000');
  assert.equal(cssColorToHex(''), undefined, 'a detached element reports no colour');
});
