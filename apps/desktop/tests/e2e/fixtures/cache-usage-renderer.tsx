import React from 'react';
import { createRoot } from 'react-dom/client';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import chat from '../../../../../packages/localization/renderer/en/chat.json';
import { ChatStreamManager } from 'cairnly-runtime-bindings/stream-manager';
import type { ChatRecord } from 'cairnly-runtime-bindings/types';
import { ChatContextIndicator } from '../../../src/renderer/src/features/chat/components/chat-context-indicator';
import { ChatSessionProvider } from '../../../src/renderer/src/features/chat/providers/chat-session-context';
import { useChatStreamStore } from '../../../src/renderer/src/features/chat/state/chat-stream-store';
import { TooltipProvider } from '../../../src/renderer/src/ui/tooltip';
import { initTheme } from '../../../src/renderer/src/lib/themes';
import '../../../src/renderer/src/globals.css';

void i18next.use(initReactI18next).init({ lng: 'en', initImmediate: false, resources: { en: { chat } } });
let manager: ChatStreamManager;
let receive: (name: string, data: Record<string, unknown>) => void;
let unsubscribe: (() => void) | undefined;
const initial: ChatRecord = {
  chat_id: 'cache-chat', title: 'Cache verification', status: 'active', is_pinned: false,
  metadata: {}, extra: {}, composer_preferences: { mode: null, llm_id: null, extra_tool_server_ids: [] },
  tool_count: 0, local_tools: [], warnings: [], messages: [], context_tokens_estimate: 1000,
  cumulative_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
};

function hydrate(record: ChatRecord) {
  unsubscribe?.();
  manager = new ChatStreamManager();
  // Only the transport boundary is controlled. Normalization, accumulation,
  // Desktop state, subscriptions and the popover are production code.
  (manager as any).socket = { onChatEvent: (_id: string, handler: typeof receive) => { receive = handler; }, offChatEvent() {} };
  const publish = () => useChatStreamStore.getState().hydrateFromStreamState('cache-workspace', 'cache-chat', manager.getState('cache-chat'));
  unsubscribe = manager.subscribe('cache-chat', publish);
  manager.hydrateFromRecord('cache-chat', { ...record, chat_id: 'cache-chat' });
  (manager as any).attachPostResumeHandler('cache-chat');
  publish();
}

Object.assign(window, { cacheFixture: {
  hydrate,
  event(name: string, payload: Record<string, unknown>) { receive(name, payload); },
  snapshot() { return manager.getState('cache-chat'); },
} });
hydrate(initial);
initTheme();
createRoot(document.getElementById('root')!).render(
  <TooltipProvider><ChatSessionProvider chatId="cache-chat" workspaceId="cache-workspace" workspaceRoot={null}>
    <main className="bg-background text-foreground" style={{ minHeight: '100vh', padding: 48 }}>
      <ChatContextIndicator modelContextLength={32000} />
    </main>
  </ChatSessionProvider></TooltipProvider>,
);
