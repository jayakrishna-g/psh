const Module = require('node:module');
const i18n = require('i18next');
i18n.init({ lng: 'en', initImmediate: false, resources: { en: { chat: {} } } });
const calls = { resolutions: [], navigation: [], external: [], files: [], browser: [], errors: [] };
exports.calls = calls;
exports.resolve = async () => ({ workspaceId: 'ws_aaaaaaaaaaaa', chatId: 'chat_bbbbbbbbbbbb', registered: false });
exports.actor = 'alice';
exports.load = async () => {
const moduleNames = ['streamdown', '@streamdown/code', '@streamdown/math', '@streamdown/cjk', '@pierre/trees'];
const modules = await Promise.all(moduleNames.map(name => import(name)));
const esm = Object.fromEntries(moduleNames.map((name, index) => [name, modules[index]]));
const originalLoad = Module._load;
try {
  Module._load = function(request, parent, isMain) {
    if (esm[request]) return esm[request];
    if (request.endsWith('.css')) return {};
    if (request === '@/lib/rpc') return { getElectronAPI: () => ({
      openChatDeepLink: async request => { calls.resolutions.push(request); return exports.resolve(request); },
      openExternalUrl: async url => { calls.external.push(url); return { ok: true }; },
    }) };
    if (request === '@/chat-dock/dock-actions') return {
      openUrlInBrowserPane: (pane, url) => { calls.browser.push({ pane, url }); return true; },
      openFileInFilesPane: (pane, path) => { calls.files.push({ pane, path }); return true; },
    };
    if (request === '@/providers/host-state-provider') return {
      getHostStateSnapshot: () => ({ user: { id: exports.actor } }),
    };
    if (request === '@/lib/host-navigation') return {
      requestChatNavigation: target => calls.navigation.push(target),
    };
    if (request === '@/features/notifications/notification-toast') return { notify: { danger: message => calls.errors.push(message) } };
    return originalLoad.call(this, request, parent, isMain);
  };
  require('tsx/cjs');
  exports.routeChatLink = require('../../src/renderer/src/features/chat/components/message-bubble/link-actions.ts').routeChatLink;
  exports.MarkdownResponse = require('../../src/renderer/src/features/chat/components/message-bubble/markdown-response.tsx').MarkdownResponse;
} finally {
  Module._load = originalLoad;
}
};
exports.reset = () => {
  Object.values(calls).forEach(values => { values.length = 0; });
  exports.actor = 'alice';
  exports.resolve = async () => ({ workspaceId: 'ws_aaaaaaaaaaaa', chatId: 'chat_bbbbbbbbbbbb', registered: false });
};
