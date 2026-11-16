const Module = require('node:module');
const React = require('react');
require('i18next').use(require('react-i18next').initReactI18next).init({
  lng: 'en', initImmediate: false, resources: { en: { chat: {} } },
});

const text = children => React.createElement('span', null, children);
const originalLoad = Module._load;
try {
  Module._load = function(request, parent, isMain) {
    // Exercise the production message/frame primitives; replace unrelated
    // transcript, annotation and action leaves at their UI boundaries.
    if (request === './assistant-message-body' || request.endsWith('/assistant-message-body')) return {
      AssistantMessageBody: props => text(props.fallbackContent), TurnOutcomeNotice: () => null,
    };
    if (request === './user-message-body') return {
      UserMessageBody: props => text(props.content), MessageAttachments: () => null,
    };
    if (request === './message-actions') return { MessageActions: () => null };
    if (request === '../branch-navigator') return { BranchNavigator: () => null };
    if (request === '../annotation-composer-popover') return { MessageAnnotationSelection: props => props.children };
    if (request === './markdown-response' || request.endsWith('/markdown-response')) return { MarkdownResponse: props => text(props.children) };
    if (request.endsWith('/coordinator-assignments')) return { CoordinatorMessageAssignments: () => null };
    return originalLoad.call(this, request, parent, isMain);
  };
  require('tsx/cjs');
  exports.MessageBubble = require('../../src/renderer/src/features/chat/components/message-bubble/message-bubble.tsx').MessageBubble;
} finally {
  Module._load = originalLoad;
}
