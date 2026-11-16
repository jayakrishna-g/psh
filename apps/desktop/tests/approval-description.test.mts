import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { createServer } from 'vite';

Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: {
  onHostMessage: () => () => {},
  onDesktopState: () => () => {},
  sendMessage: () => {},
} } });
// Persisted renderer stores hydrate at import; give them an empty storage.
const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, String(value)); },
  removeItem: (key: string) => { storage.delete(key); },
} });
const desktop = new URL('../', import.meta.url);
const hmrServer = createHttpServer();
const vite = await createServer({
  configFile: false, root: fileURLToPath(desktop), logLevel: 'silent',
  server: { middlewareMode: true, hmr: { server: hmrServer } },
  resolve: { alias: {
    '@': fileURLToPath(new URL('src/renderer/src', desktop)),
    '@shared': fileURLToPath(new URL('src/shared', desktop)),
  } },
});
after(async () => { await vite.close(); hmrServer.close(); });
const { ApprovalSheet } = await vite.ssrLoadModule('/src/renderer/src/features/chat/components/chat-shell/approval-sheet.tsx');
const i18n = createInstance();
await i18n.init({ lng: 'en', resources: { en: { chat: JSON.parse(readFileSync(new URL('../../../packages/localization/renderer/en/chat.json', import.meta.url), 'utf8')) } } });

type Call = {
  tool_call_id: string; tool_name: string; args: Record<string, unknown>;
  persist_scope?: 'chat' | 'none'; persist_options?: { label: string; pattern: string }[];
};

function render(tool_calls: Call[]): string {
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n },
    React.createElement(ApprovalSheet, {
      workspaceId: 'ws1', runtimeUrl: 'http://runtime.test', chatId: 'chat-1',
      pending: { kind: 'approval', request_id: 'req-1', tool_calls },
    })));
}

const descriptions = (html: string) => [...html.matchAll(/<p data-approval-description[^>]*>([^<]*)<\/p>/g)].map(match => match[1]);

test('a single approval shows the call description under its question, above the exact command', () => {
  const html = render([{ tool_call_id: 'call-1', tool_name: 'execute', args: {
    command: 'npm test -- --runInBand', description: 'Run regression tests',
  } }]);
  assert.deepEqual(descriptions(html), ['Run regression tests']);
  const header = html.slice(html.indexOf('data-approval-header'), html.indexOf('data-approval-command'));
  assert.match(header, /Run regression tests/, 'The description labels the request in its header');
  assert.match(html, /data-approval-command[^>]*>[\s\S]*npm test -- --runInBand/, 'The command stays the source of truth');
});

test('batch rows each show their own description', () => {
  const html = render([
    { tool_call_id: 'call-1', tool_name: 'execute', args: { command: 'npm run build', description: 'Build the app' } },
    { tool_call_id: 'call-2', tool_name: 'run_in_background', args: { command: 'npm run dev', description: 'Start the dev server' } },
    { tool_call_id: 'call-3', tool_name: 'execute', args: { command: 'git status' } },
  ]);
  assert.deepEqual(descriptions(html), ['Build the app', 'Start the dev server']);
});

test('calls without a description keep the plain approval card', () => {
  const html = render([{ tool_call_id: 'call-1', tool_name: 'execute', args: { command: 'git status', description: '   ' } }]);
  assert.deepEqual(descriptions(html), []);
  assert.match(html, /git status/);
});

test("an external agent's request is allowed for the chat, in words, or not remembered", () => {
  const chat = render([{
    tool_call_id: 'call-1', tool_name: 'Run command', args: { command: 'git status' },
    persist_scope: 'chat', persist_options: [{ label: 'git commands', pattern: 'execute:git' }],
  }]);
  assert.match(chat, /Allow for this chat/);
  assert.match(chat, /git commands/);
  assert.doesNotMatch(chat, /Allow for this project|execute:git/);
  // Nothing sensible to remember (a chained command): only once or deny.
  const once = render([{
    tool_call_id: 'call-2', tool_name: 'Run command', args: { command: 'git a && rm b' },
    persist_scope: 'none', persist_options: [],
  }]);
  assert.doesNotMatch(once, /Allow for this (chat|project)/);
  assert.match(once, /Allow once/);
});
