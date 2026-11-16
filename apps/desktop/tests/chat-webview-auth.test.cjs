const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const repoRoot = path.join(root, '..', '..');

function repoSource(relativePath) {
  return readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

test('chat mode can launch desktop sign-in when hosted auth is rejected', () => {
  const chat = JSON.parse(repoSource('packages/localization/renderer/en/chat.json'));
  assert.equal(chat.chat_webview_sign_in_again, 'Sign in again');
  assert.match(chat.chat_webview_finish_sign_in_detail, /Chat mode will retry once it completes/);
});
