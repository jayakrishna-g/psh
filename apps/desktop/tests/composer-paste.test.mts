import assert from 'node:assert/strict';
import test from 'node:test';

import {
  LONG_PASTE_THRESHOLD_BYTES,
  scratchPasteFrom,
} from '../src/renderer/src/features/chat/scratchpad/composer-scratchpad.ts';

type FakeItem = { kind: string; type: string; getAsFile: () => File | null };
const clipboard = (text: string, items: FakeItem[] = []) => ({
  items: items as unknown as DataTransferItemList,
  getData: (format: string) => (format === 'text/plain' ? text : ''),
});
const image = (name = 'shot.png') => {
  const file = new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });
  return { kind: 'file', type: 'image/png', getAsFile: () => file };
};

test('long text and images become scratchpad attachments; short text pastes inline', () => {
  assert.equal(scratchPasteFrom(clipboard('hello')), null);
  assert.equal(scratchPasteFrom(clipboard('a'.repeat(LONG_PASTE_THRESHOLD_BYTES))), null, 'the boundary is strict');
  assert.deepEqual(scratchPasteFrom(clipboard('a'.repeat(LONG_PASTE_THRESHOLD_BYTES + 1))), {
    kind: 'text',
    text: 'a'.repeat(LONG_PASTE_THRESHOLD_BYTES + 1),
  });
  const pasted = scratchPasteFrom(clipboard('caption', [image()]));
  assert.equal(pasted?.kind, 'images', 'an image wins over the text beside it');
  assert.equal(pasted?.kind === 'images' && pasted.files[0]?.name, 'shot.png');
  // Non-image files fall through to the text rule.
  assert.equal(scratchPasteFrom(clipboard('notes', [{ kind: 'file', type: 'application/pdf', getAsFile: () => null }])), null);
});
