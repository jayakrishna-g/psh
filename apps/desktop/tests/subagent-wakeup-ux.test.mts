import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = (path: string) => readFileSync(new URL(`../src/renderer/src/${path}`, import.meta.url), 'utf8');
const CHAT = 'features/chat/components';

test('the Tasks panel, its strip and the dock use a neutral Activity icon, not a brand logo', () => {
  for (const file of [
    `${CHAT}/tasks-panel.tsx`,
    `${CHAT}/chat-shell/agents-strip.tsx`,
    'chat-dock/ConversationMiniDock.tsx',
    'chat-dock/MiniDockAddPanel.tsx',
  ]) {
    const text = source(file);
    assert.doesNotMatch(text, /SiCloudflareworkers|react-icons\/si/, file);
    assert.match(text, /Activity/, file);
  }
});
