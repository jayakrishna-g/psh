// Render the production composer, registry, coalescer, and Zustand store.
// Only unrelated workspace discovery / native-shell integration is stubbed.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { ChatInputComposer } from '../../apps/desktop/src/renderer/src/features/chat/components/chat-input-composer';
import { DesktopStreamRegistry } from '../../apps/desktop/src/renderer/src/lib/desktop-stream-manager';
import { useChatStreamStore, chatStreamKey } from '../../apps/desktop/src/renderer/src/features/chat/state/chat-stream-store';
import { useActiveChatStore } from '../../apps/desktop/src/renderer/src/state/active-chat-store';
import { ChatStreamManager } from '../../packages/runtime-bindings/src/streaming-core/stream-manager';
import { configureRuntimeClientIdentity } from '../../packages/runtime-bindings/src/core/client-identity';
import { SubAgentTaskDetails } from '../../apps/desktop/src/renderer/src/features/chat/components/subagent-panel';
import { useSubAgentTasks } from '../../apps/desktop/src/renderer/src/features/chat/hooks/use-stream-state';
import { SpaceProvider } from '../../apps/desktop/src/renderer/src/providers/space-provider';
import enChat from '../../packages/localization/renderer/en/chat.json';

declare const TEST_CONFIG: { url: string; chatId: string; version: string; variant: string; subagents?: boolean };
const config = TEST_CONFIG;
const target = { workspaceId: 'ws1', runtimeUrl: config.url, chatId: config.chatId };
const key = chatStreamKey(target.workspaceId, target.chatId);
const prefs = { mode: 'edit', llm_id: 'mock-llm', extra_tool_server_ids: [] };
const errors: string[] = [];
// The standalone fixture has no native Space IPC; Runtime traffic uses the URL above.
Object.assign(window, { electronAPI: {
  onSpacesChanged: () => () => {},
  reportAppIssue: () => Promise.reject(new Error('Native issue storage is unavailable in this fixture.')),
} });
window.addEventListener('error', (event) => errors.push(event.message));
window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)));
configureRuntimeClientIdentity({ name: 'desktop', version: config.version, variant: config.variant });
let streamManager: ChatStreamManager;
const registry = new DesktopStreamRegistry({
  autoConnectRemote: false,
  requestLocalAuthVerification: () => {},
  createStreamManager: (options) => (streamManager = new ChatStreamManager({
    ...options, promptAdmissionTimeoutMs: 1_000, promptCommitTimeoutMs: 5_000,
  })),
});
registry.setLocalRuntimeUrl(config.url);
// Keep the shortened admission budget longer than Socket.IO's retry backoff,
// as it is in production (35s admission versus <=30s backoff). Change timers,
// not connect/disconnect events or the recovery implementation under test.
const raw = (streamManager! as unknown as { socket: { socket: import('socket.io-client').Socket } }).socket.socket;
raw.io.reconnectionDelay(20).reconnectionDelayMax(50).randomizationFactor(0);
useActiveChatStore.setState({ openedChatKeys: new Set([key]) });
const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const chat = {
  chat_id: config.chatId, workspace_id: 'ws1', title: 'Reconnect test',
  composer_preferences: prefs, metadata: {}, extra: {}, scope: { kind: 'workspace' },
} as React.ComponentProps<typeof ChatInputComposer>['chat'];
const llms = [{ llm_id: 'mock-llm', name: 'Controlled model', display_name: 'Controlled model' }] as React.ComponentProps<typeof ChatInputComposer>['llms'];

// Each child as the Tasks panel shows it once its card is opened.
function SubAgentTasks() {
  const tasks = useSubAgentTasks(target.workspaceId, target.chatId);
  return <div data-subagent-tasks>
    {tasks.map((task) => <SubAgentTaskDetails key={task.taskId} task={task} />)}
  </div>;
}

function App() {
  const working = useChatStreamStore((state) => state.workingByChatId[key] ?? false);
  return <QueryClientProvider client={query}>
    <SpaceProvider>
    {config.subagents && <SubAgentTasks />}
    <ChatInputComposer
      chat={chat} llms={llms} mcpServers={[]} resolved={null}
      onRefreshLlms={() => {}} isRefreshingLlms={false}
      runtimeUrlOverride={config.url} localPathAttachmentsEnabled={false}
      isBusy={working} onStop={() => registry.cancel(target)}
      onSubmit={async (prompt, preferences) => (await registry.send(target, prompt, preferences)).accepted}
    />
    </SpaceProvider>
  </QueryClientProvider>;
}

void i18next.use(initReactI18next).init({
  lng: 'en', fallbackLng: 'en', resources: { en: { chat: {
    ...enChat,
    send_message: 'Send message', queue_message: 'Queue message', stop_generating: 'Stop generating',
  } } }, interpolation: { escapeValue: false },
}).then(() => {
  createRoot(document.getElementById('root')!).render(<App />);
  (window as any).reconnectHarness = {
    state: () => ({
      working: useChatStreamStore.getState().workingByChatId[key] ?? false,
      status: useChatStreamStore.getState().statusByChatId[key],
      error: useChatStreamStore.getState().errorByChatId[key],
      messages: registry.getState(target).messages,
      connected: raw.connected,
      subAgentTasks: registry.getState(target).subAgentTasks,
      errors,
    }),
    close: () => registry.disconnectAll(),
  };
  if (config.subagents) void registry.openChat(target);
});
