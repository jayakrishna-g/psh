const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
// Only the external host/runtime/chat engine boundaries are replaced. The
// production panel and shared buttons render unchanged, without a live runtime.
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@/features/chat/components/chat-shell/chat-shell') return { ChatShell: () => null };
  if (request === '@/providers/host-state-provider') return {
    useUser: () => ({ id: 'user-a' }), useRuntimeUrl: () => 'http://runtime',
  };
  if (request === '@/features/workspace/hooks/use-workspace-chats') return {
    useWorkspaceChats: () => ({ data: { pinnedChats: [], recentChats: [{ chat_id: 'chat-a', title: 'Current task' }] }, refetch: async () => {} }),
  };
  if (request === '@/lib/desktop-stream-manager') return {
    desktopStreamRegistry: { disconnectAll() {}, setLocalRuntimeUrl() {} },
  };
  if (request === '@/lib/rpc') return { getElectronAPI: () => { throw new Error('SSR must not call IPC'); } };
  return originalLoad.call(this, request, parent, isMain);
};
require('tsx/cjs');
const { PetChatPanel } = require('../src/renderer/src/features/desktop-pet/PetChatPanel.tsx');
Module._load = originalLoad;

test('expanded chat offers history, continue and close without duplicate New chat or Pin actions', () => {
  const html = renderToStaticMarkup(React.createElement(PetChatPanel));
  const labels = [...html.matchAll(/<button\b[^>]*aria-label="([^"]+)"/g)]
    .map((match) => match[1]).filter((label) => !label.startsWith('Resize'));
  assert.deepEqual(labels, ['Show Pet history', 'Continue in Cairnly', 'Close Pet']);
});

test('Pet chat sits on the app canvas and follows the theme, with no fixed palette', () => {
  const html = renderToStaticMarkup(React.createElement(PetChatPanel));
  // The canvas at 96% with the floating panels' hairline edge, light or dark.
  assert.doesNotMatch(html, /data-tone=|--ghost-mode-/);
  assert.match(html, /class="ghost-mode-surface(?=[^"]*\bborder-edge\b)(?=[^"]*\bbg-background\/96\b)/);
});
