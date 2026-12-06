import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import chat from '../../../../../packages/localization/renderer/en/chat.json';
import common from '../../../../../packages/localization/renderer/en/common.json';
import { EMPTY_STREAM_STATE, type ForegroundExec } from 'cairnly-runtime-bindings/stream-manager';
import { StructuredMessageBuilder } from 'cairnly-runtime-bindings/structured';
import type { RuntimeStreamEvent } from 'cairnly-runtime-bindings/types';
import { StreamingMessageBubble } from '../../../src/renderer/src/features/chat/components/message-bubble/streaming-message-bubble';
import { getTranscriptRowKey, useChatStreamStore } from '../../../src/renderer/src/features/chat/state/chat-stream-store';
import { useStreamingMessages } from '../../../src/renderer/src/features/chat/hooks/use-stream-state';
import { TooltipProvider } from '../../../src/renderer/src/ui/tooltip';
import { setAppearanceMode } from '../../../src/renderer/src/lib/theme/store';
import '../../../src/renderer/src/globals.css';

void i18next.use(initReactI18next).init({
  lng: 'en', initImmediate: false, resources: { en: { chat, common } },
});
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const builder = new StructuredMessageBuilder();
builder.setPendingAssistantId('reply');
let streaming = true;
let completedLayouts = 0;
let foregroundExecs: ForegroundExec[] = [];
let activeAutoReviews: Record<string, string> = {};

function publish() {
  useChatStreamStore.getState().hydrateFromStreamState('workspace', 'chat', {
    ...EMPTY_STREAM_STATE,
    messages: builder.getMessages(),
    status: streaming ? 'streaming' : 'done',
    streamingMessageId: streaming ? builder.getMessages()[0]?.id ?? null : null,
    foregroundExecs,
    activeAutoReviews,
  });
}

Object.assign(window, { streamingFixture: {
  theme(mode: string) {
    setAppearanceMode(mode === 'dark' ? 'dark' : 'light');
  },
  event(event: RuntimeStreamEvent) { builder.applyEvent(event); publish(); },
  complete() { streaming = false; publish(); },
  commit() {
    const reply = builder.getMessages()[0]!;
    builder.applyEvent({ type: 'committed_message', message: {
      message_id: 'stored-reply', chat_id: 'chat', role: 'assistant',
      content: reply.content, metadata: {}, variant_count: 1,
      content_parts: reply.contentParts.flatMap<Record<string, unknown>>((part) => {
        if (part.type === 'text' || part.type === 'reasoning') return [{ type: part.type, text: part.content }];
        if (part.type === 'tool_call') return [
          { type: 'tool_use', id: part.id, name: part.name, input: part.args, state: part.state },
          ...(part.output === undefined ? [] : [{ type: 'tool_result', tool_use_id: part.id, name: part.name, output: part.output, is_error: part.isError }]),
        ];
        return [part];
      }),
    } });
    publish();
  },
  completedLayouts: () => completedLayouts,
  snapshot: () => ({ execs: useChatStreamStore.getState().foregroundExecsByChatId, messages: builder.getMessages() }),
  review(name: string | null) { activeAutoReviews = name ? { review: name } : {}; publish(); },
  liveOutput(output: string) {
    foregroundExecs = [{
      tool_call_id: 'cmd', exec_id: 'exec', command: 'npm test',
      output, running: true, exit_code: null,
    }];
    publish();
  },
} });

function Fixture() {
  const { messages, streamingMessageId } = useStreamingMessages('workspace', 'chat');
  return <div className="min-h-screen bg-background text-foreground"><main className="mx-auto w-full max-w-3xl p-4">
    <StreamingMessageBubble
      key={getTranscriptRowKey('workspace', 'chat', messages[0]!.id)}
      workspaceId="workspace" chatId="chat" fallback={messages[0]!}
      isStreaming={streamingMessageId === messages[0]!.id} isLastMessage
      collapseWorkOnMount={!streaming && location.hash !== '#history'}
      onWorkCollapseComplete={() => { completedLayouts += 1; }}
    />
  </main></div>;
}

if (location.hash === '#history') {
  builder.applyEvent({ type: 'text_delta', text: 'I will inspect it.' });
  builder.applyEvent({ type: 'tool_call', call_id: 'read', name: 'read_file', arguments: '{"path":"chat.tsx"}' });
  builder.applyEvent({ type: 'tool_result', call_id: 'read', name: 'read_file', output: 'File contents' });
  builder.applyEvent({ type: 'text_delta', text: 'The final answer.' });
  (window as any).streamingFixture.commit();
  streaming = false;
}
setAppearanceMode('dark');
publish();
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={client}><TooltipProvider><Fixture /></TooltipProvider></QueryClientProvider>,
);
