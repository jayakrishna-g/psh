const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const desktopRoot = path.join(__dirname, '..');

function source(relativePath) {
  return readFileSync(path.join(desktopRoot, relativePath), 'utf8');
}

// Everything that lines up with the chat composer: the transcript rows, the
// follow-up row, the composer itself, the sheets that cover it, the load
// notice, the loading skeleton and the empty states.
const CHAT_RAILS = [
  'src/renderer/src/features/chat/components/chat-shell/chat-shell.tsx',
  'src/renderer/src/features/chat/components/chat-shell/bottom-sheet.tsx',
  'src/renderer/src/features/chat/components/chat-shell/chat-load-state.tsx',
  'src/renderer/src/features/chat/components/chat-input-composer.tsx',
  'src/renderer/src/ui/skeletons.tsx',
];

test('every rail aligned to the chat composer uses the reading column', () => {
  for (const file of CHAT_RAILS) {
    const text = source(file);
    assert.match(text, /max-w-chat/, `${file} should use max-w-chat`);
    assert.doesNotMatch(text, /max-w-5xl/, `${file} still uses the old 64rem rail`);
  }
  // The transcript rows and the composer must share the same rail.
  assert.match(source(CHAT_RAILS[0]), /mx-auto w-full max-w-chat px-2 pb-1 sm:px-2/);
  assert.match(source(CHAT_RAILS[3]), /compact \? 'max-w-3xl gap-0\.5' : 'max-w-chat gap-1'/);
});
