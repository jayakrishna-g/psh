import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { ExecuteLiveTerminal } from '../../../src/renderer/src/features/chat/components/message-bubble/execute-live-terminal';
import { AgentsStrip } from '../../../src/renderer/src/features/chat/components/chat-shell/agents-strip';
import { QueuedPrompts } from '../../../src/renderer/src/features/chat/components/queued-prompts';
import { MessageBubble } from '../../../src/renderer/src/features/chat/components/message-bubble/message-bubble';
import { BackgroundTasksPanel } from '../../../src/renderer/src/features/chat/components/background-tasks-panel';
import { useStreamState } from '../../../src/renderer/src/features/chat/hooks/use-stream-state';
import { useActiveChatStore } from '../../../src/renderer/src/state/active-chat-store';
import { useChatStreamStore } from '../../../src/renderer/src/features/chat/state/chat-stream-store';
import { wakeupUpdateSummaries } from '../../../src/renderer/src/features/chat/lib/task-wakeup';
import { desktopStreamManager } from '../../../src/renderer/src/lib/desktop-stream-manager';
import { configureRuntimeClientIdentity } from 'cairnly-runtime-bindings/client-identity';
import { version } from '../../../package.json';
import type { ChatRecord } from 'cairnly-runtime-bindings/types';
import translations from '../../../../../packages/localization/renderer/en/chat.json';
import { TooltipProvider } from '../../../src/renderer/src/ui/tooltip';
import { setAppearanceMode, setSpaceThemeOverride } from '../../../src/renderer/src/lib/theme/store';
import { themeFromLegacyColors } from '../../../src/renderer/src/lib/theme/legacy-migration';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConversationMiniDock } from '../../../src/renderer/src/chat-dock/ConversationMiniDock';
import { getMiniDockApi, showPaneTool, closeMiniDockPanel } from '../../../src/renderer/src/chat-dock/dock-actions';
import { setPaneState, patchChatSidePanelState, getChatSidePanelState } from '../../../src/renderer/src/chat-dock/conversation-pane-state-store';
import '../../../src/renderer/src/globals.css';

const runtimeUrl = (window as any).executeTestRuntimeUrl as string;
const workspaceId = 'ws1';
configureRuntimeClientIdentity({ name: 'cairnly-desktop', version });
desktopStreamManager.configureLocalRuntimeConnection(runtimeUrl, 'isolated-execute-test');
desktopStreamManager.setLocalRuntimeUrl(runtimeUrl);
void i18next.use(initReactI18next).init({
  lng: 'en', resources: { en: { chat: translations } }, initImmediate: false,
});

function Fixture() {
  const [chatId, setChatId] = useState('manual');
  const [dockEpoch, setDockEpoch] = useState(0);
  const dockPane = 'acceptance-dock';
  const previousDockApi = useRef<ReturnType<typeof getMiniDockApi>>(null);
  const stream = useStreamState(workspaceId, chatId);
  const parts = stream.messages
    .filter(message => message.role === 'user' || message.role === 'assistant')
    .flatMap(message => message.contentParts);
  const wakeupUpdates = wakeupUpdateSummaries(stream.messages);
  const execute = parts.findLast(part => part.type === 'tool_call' && part.name === 'execute');
  Object.assign(window, {
    executeHandoff: {
      setTheme: (mode: string, surface: string | null) => {
        setAppearanceMode(mode === 'dark' ? 'dark' : 'light');
        // A main-area colour of its own: a theme made from it, as a Space's would be.
        setSpaceThemeOverride(surface ? themeFromLegacyColors('fixture', 'Fixture', { accent: '#1b4ed8', surface, darkSurface: surface }) : null);
      },
      open: async (id: string) => {
        setChatId(id);
        useActiveChatStore.getState().setOpenedChats([{ workspaceId, chatId: id }]);
        await desktopStreamManager.openChat({ workspaceId, chatId: id, runtimeUrl });
      },
      send: (id: string) => desktopStreamManager.send(
        { workspaceId, chatId: id, runtimeUrl }, 'Run the controlled command',
        { mode: 'dangerous-edit', llm_id: 'mock-llm', extra_tool_server_ids: [] },
      ),
      sendText: (id: string, prompt: string) => desktopStreamManager.send(
        { workspaceId, chatId: id, runtimeUrl }, prompt,
        { mode: 'dangerous-edit', llm_id: 'mock-llm', extra_tool_server_ids: [] },
      ),
      state: () => desktopStreamManager.getState({ workspaceId, chatId, runtimeUrl }),
      hydrate: (record: ChatRecord) => desktopStreamManager.hydrateFromRecord({ workspaceId, chatId, runtimeUrl }, record),
      showDock: () => {
        previousDockApi.current = getMiniDockApi(dockPane);
        setPaneState(dockPane, { workspaceId, chatId });
        patchChatSidePanelState(workspaceId, chatId, {
          activeTool: 'tasks', toolsCollapsed: false, fileTreeVisible: false,
        });
        setDockEpoch(epoch => epoch + 1);
      },
      dock: () => {
        const api = getMiniDockApi(dockPane);
        return api && {
          ready: api !== previousDockApi.current,
          active: api.activePanel?.id,
          panels: api.panels.map(panel => ({ id: panel.id, group: panel.group.id })),
          groups: api.groups.length,
          layout: api.toJSON(),
        };
      },
      showTool: (tool: 'tasks' | 'monitor' | 'plan') => showPaneTool(dockPane, tool),
      seedSubagents: () => {
        const task = (taskId: string, description: string) => ({
          taskId, description, parentToolCallId: 'task-' + taskId, depth: 1,
          subagentType: 'general-purpose', status: 'completed' as const, text: '', thinking: '',
          toolCalls: [], output: 'Result for ' + description, startedAt: 1, completedAt: 2,
        });
        useChatStreamStore.getState().hydrateFromStreamState(workspaceId, chatId, {
          ...desktopStreamManager.getState({ workspaceId, chatId, runtimeUrl }),
          subAgentTasks: { ...Object.fromEntries(Array.from({length: 51}, (_, index) => { const old = task('old-' + index, 'Older finished task ' + index); return [old.taskId, {...old, startedAt: 0}]; })),
            'long-task': { ...task('long-task', 'Long task just finished'), startedAt: 0, completedAt: Date.now() },
            'child-a': task('child-a', 'Selected child'), 'child-b': task('child-b', 'Other child') },
          taskMonitors: [{ task_id: 'child-a', kind: 'subagent', label: 'Selected child', listening: false, status: 'completed' }],
        });
      },
      restoreTaskState: () => useChatStreamStore.getState().hydrateFromStreamState(
        workspaceId, chatId, desktopStreamManager.getState({ workspaceId, chatId, runtimeUrl }),
      ),
      closeTool: (panelId: string) => closeMiniDockPanel(dockPane, panelId),
      remountDock: () => {
        patchChatSidePanelState(workspaceId, chatId, {
          ...getChatSidePanelState(workspaceId, chatId),
          miniDockState: getMiniDockApi(dockPane)!.toJSON(), activeTool: 'tasks',
        });
        setDockEpoch(epoch => epoch + 1);
      },
    },
  });
  return <>
    <section id="foreground">
      {execute?.type === 'tool_call' && <ExecuteLiveTerminal
        key={chatId} workspaceId={workspaceId} chatId={chatId} id={execute.id}
        args={execute.args} state={execute.state} output={execute.output} shellId={execute.shellId}
        paneId={dockPane}
      />}
    </section>
    <section id="background" style={{ marginTop: 16 }}>
      <BackgroundTasksPanel paneId="test" workspaceId={workspaceId} chatId={chatId} />
    </section>
    <section id="task-activity"><AgentsStrip
      workspaceId={workspaceId} chatId={chatId} paneId={dockPane}
      onToggleTasks={() => showPaneTool(dockPane, 'tasks')} /></section>
    <section id="queue"><QueuedPrompts queuedPrompts={stream.queuedPrompts} steeringPrompts={stream.steeringPrompts}
      isBusy={stream.status === 'streaming'}
      onSteer={id => desktopStreamManager.steerQueuedPrompt({ workspaceId, chatId, runtimeUrl }, id)} /></section>
    <section id="steered-messages">{stream.messages.filter(message => message.metadata?.kind === 'steered').map(message =>
      <MessageBubble key={message.id} workspaceId={workspaceId} chatId={chatId} message={message} isStreaming={false} wakeupUpdates={wakeupUpdates.get(message.id)} />)}</section>
    <section id="runtime-activity">{stream.messages.filter(message => message.metadata?.kind === 'runtime_event').map(message =>
      <MessageBubble key={message.id} workspaceId={workspaceId} chatId={chatId} message={message} isStreaming={false} wakeupUpdates={wakeupUpdates.get(message.id)} />)}</section>
    <section id="notifications">
      {parts.filter(part => part.type === 'text').map((part, index) =>
        <p key={index}>{part.type === 'text' ? part.content : ''}</p>)}
    </section>
    {dockEpoch > 0 && <section id="dock" style={{ height: 500 }}>
      <ConversationMiniDock key={dockEpoch} paneId={dockPane} workspaceId={workspaceId} chatId={chatId}
        renderChatPanel={() => <p>Controlled conversation</p>} />
    </section>}
  </>;
}
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}><TooltipProvider><Fixture /></TooltipProvider></QueryClientProvider>,
);
