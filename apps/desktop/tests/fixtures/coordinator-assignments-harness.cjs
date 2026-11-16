const Module = require('node:module');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { QueryClient, QueryClientProvider } = require('@tanstack/react-query');
require('i18next').use(require('react-i18next').initReactI18next).init({
  lng: 'en', initImmediate: false, resources: { en: { chat: {} } },
});

let scope;
const originalLoad = Module._load;
let CoordinatorAssignments;
try {
  Module._load = function(request, parent, isMain) {
    if (request.endsWith('/providers/host-state-provider')) return { useUser: () => scope.user };
    if (request.endsWith('/chat-dock/conversation-visibility')) return { useConversationVisible: () => scope.visible };
    if (request.endsWith('/providers/chat-session-context')) return { useChatSession: () => ({}) };
    if (request.endsWith('/message-bubble/link-actions')) return { routeChatLink: () => {} };
    // The list starts collapsed; these tests are about what it shows once open.
    if (request.endsWith('/ui/collapsible')) {
      const shown = ({ children }) => React.createElement('div', null, children);
      return { Collapsible: shown, CollapsibleContent: shown, CollapsibleTrigger: shown };
    }
    if (request === './api' && /[\\/]features[\\/]manager[\\/]/.test(parent?.filename ?? '')) return { refreshManagerLists: () => {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  require('tsx/cjs');
  CoordinatorAssignments = require('../../src/renderer/src/features/manager/coordinator-assignments.tsx').CoordinatorAssignments;
} finally {
  Module._load = originalLoad;
}

exports.render = function render({ runtimeUrl, user = { id: 'qa-user' }, visible = true, cached = null }) {
  scope = { user, visible };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  if (cached) client.setQueryData(['manager-worker-status', runtimeUrl, user?.id, ['worker-a']], { chats: cached });
  try {
    return renderToStaticMarkup(React.createElement(QueryClientProvider, { client },
      React.createElement(CoordinatorAssignments, { chatIds: ['worker-a'], runtimeUrl, latest: true })));
  } finally {
    client.clear();
  }
};
