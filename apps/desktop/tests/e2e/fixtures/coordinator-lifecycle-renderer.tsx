// Real Coordinator page, composer, refresh bridge and UI stores; only IPC/HTTP
// and Dockview's imperative port are controlled. No live Runtime is contacted.
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRootRoute, createRoute, createRouter, createMemoryHistory, Outlet, RouterProvider } from '@tanstack/react-router';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import type { DockviewApi } from 'dockview';
import { ManagerPage } from '../../../src/renderer/src/features/manager/ManagerPage';
import { ManagerFeatureBridge } from '../../../src/renderer/src/features/manager/ManagerFeatureBridge';
import { SidebarProvider } from '../../../src/renderer/src/ui/sidebar';
import { TooltipProvider } from '../../../src/renderer/src/ui/tooltip';
import { SpaceProvider } from '../../../src/renderer/src/providers/space-provider';
import { useChatStreamStore } from '../../../src/renderer/src/features/chat/state/chat-stream-store';
import { useRendererPreferencesStore, DEFAULT_DEFAULTS } from '../../../src/renderer/src/state/preferences-store';
import { DEFAULT_EXPERIMENTAL_FEATURES } from '../../../src/shared/experimental-features';
import { createAppIssue, type AppIssueInput } from '../../../src/shared/app-issues';
import { EMPTY_STREAM_STATE } from 'cairnly-runtime-bindings/stream-manager';
import { createEmptyClientViewState, type HostToUiMessage } from 'cairnly-runtime-bindings/protocol';
import { useActiveChatStore } from '../../../src/renderer/src/state/active-chat-store';
import { isChatActivityUnread, useUnreadChatsStore } from '../../../src/renderer/src/state/unread-chats-store';
import { createNotificationBus } from '../../../src/renderer/src/features/notifications/notification-bus';
import { registerActivityStoreConsumer } from '../../../src/renderer/src/features/notifications/consumers/activity-store-consumer';
import { registerRootDock, updateRootDock } from '../../../src/renderer/src/chat-dock/root-dock-registry';
import { setPaneState, getAllPaneStates } from '../../../src/renderer/src/chat-dock/conversation-pane-state-store';
import { syncOpenedChats } from '../../../src/renderer/src/chat-dock/dock-actions';
import { useChatUiStore } from '../../../src/renderer/src/chat-dock/chat-ui-store';
import { desktopStreamRegistry } from '../../../src/renderer/src/lib/desktop-stream-manager';
import { getElectronAPI, type DesktopExtendedState } from '../../../src/renderer/src/lib/rpc';
import { ChatDock } from '../../../src/renderer/src/chat-dock/ChatDock';
import chatCopy from '../../../../../packages/localization/renderer/en/chat.json';
import sidebarCopy from '../../../../../packages/localization/renderer/en/sidebar.json';
import errorsCopy from '../../../../../packages/localization/renderer/en/errors.json';

const runtimeUrl = new URLSearchParams(location.search).get('runtimeUrl')!;
const workspaceId = 'internal-manager';
const chatId = 'manager-fixture';
const user = { id: 'coordinator-user', email: 'test@example.com' };
const testWindow = window as typeof window & {
  managerHostMessage: (message: HostToUiMessage) => void;
  managerDesktopState: (state: Partial<DesktopExtendedState>) => void;
  touchHiddenDock?: () => void;
  coordinatorTest: typeof coordinatorTest;
};
const calls: Array<{ method: string; url: string; body: unknown }> = [];
let archived = false;
let resolveArchive: (() => void) | undefined;
let holdArchive = false;
let record = {
  chat_id: chatId, workspace_id: workspaceId, title: 'Space Assistant', status: 'active', is_pinned: false,
  metadata: { cairnly_internal_purpose: 'manager' }, extra: {}, model: 'model-a',
  composer_preferences: { mode: 'edit', llm_id: 'model-a', extra_tool_server_ids: [], auto_mode: true },
  tool_count: 11, local_tools: [], warnings: [], cwd: '/isolated/manager',
  messages: [{ message_id: 'answer', chat_id: chatId, role: 'assistant', content: 'Coordinator ready.', metadata: {}, variant_count: 1 }],
};
function snapshot() {
  return { activeSpaceId: 'space_local', spaces: [{
    id: 'space_local', name: 'This Mac', icon: 'monitor', color: '#66c2e9', surface: null,
    kind: 'local', isActive: true, status: 'connected', connected: true, runtimeUrl,
    runtimeTransportToken: null, generation: 1, hostId: null, workspaceIds: ['worker-project'],
    lastActiveWorkspaceId: 'worker-project', error: null, failure: null, connection: null,
  }] };
}
window.fetch = async (input, init) => {
  const request = new Request(input, init);
  const { pathname } = new URL(request.url);
  const body = request.method === 'GET' ? null : await request.json();
  calls.push({ method: request.method, url: request.url, body });
  if (pathname === '/api/manager/settings') return Response.json({ enabled: true, llm_id: 'model-a', last_checked_at: null });
  if (pathname === '/api/manager/session') return Response.json({ workspace_id: workspaceId, chat_id: chatId, workspace_root: '/isolated/manager' });
  if (pathname === '/llm/v1/models') return Response.json({ data: ['a', 'b'].map(id => ({
    id: `model-${id}`, display_name: `Model ${id.toUpperCase()}`, supports_reasoning: true,
    reasoning_levels: ['low', 'high'], default_reasoning_effort: 'low', context_length: 100000,
  })) });
  if (pathname === `/api/workspaces/${workspaceId}/chats/${chatId}`) {
    if (request.method === 'PATCH') record = { ...record, composer_preferences: body.composer_preferences };
    return Response.json(record);
  }
  if (pathname === '/api/workspaces/worker-project/chats/worker-chat') {
    if (holdArchive) await new Promise<void>(resolve => { resolveArchive = resolve; });
    return Response.json({ ...record, workspace_id: 'worker-project', chat_id: 'worker-chat', status: archived ? 'archived' : 'active' });
  }
  if (pathname === '/api/store/composer/resolve') return Response.json(record.composer_preferences);
  if (pathname === '/api/manager/worker-status') return Response.json({ chats: [] });
  if (pathname.endsWith('/git/status')) return Response.json({ is_git_repo: false });
  if (pathname.endsWith('/plan')) return Response.json(null);
  if (pathname.endsWith('/scratchpad/providers')) return Response.json([]);
  throw new Error(`Unexpected Runtime request: ${request.method} ${pathname}`);
};
Object.assign(getElectronAPI(), {
  reportAppIssue: async (input: AppIssueInput) => {
    const issue = createAppIssue(input);
    console.error('Coordinator lifecycle fixture app issue:', JSON.stringify(issue));
    return issue;
  },
  listLocalWorkspaces: async () => [{ id: 'worker-project', workspaceRoot: '/isolated/worker' }],
  reconcileManagerWorkspaces: async () => false,
  listSpaces: async () => snapshot(), listRemoteWorkspaces: async () => [],
  getPreferences: async () => ({}), setPreferences: async () => {},
  refreshWorkspaceGitStates: async () => [],
  onSshBootstrapProgress: () => () => {}, onSshHostStateChanged: () => () => {},
  onSpacesChanged: () => () => {},
  getOnboardingSession: async () => ({ completedAt: '2026-10-04T12:00:00Z', state: { tours: {
    seen: { 'space-coordinator-intro': '2026-10-04T12:00:00Z' }, completed: {} },
  } }),
  markTourSeen: async () => ({}), detectEditors: async () => [],
});
function setHost(account = user) {
  testWindow.managerHostMessage({ type: 'initState', state: {
    ...createEmptyClientViewState(), runtimeUrl, runtimeStatus: 'ready', user: account,
    workspaceRuntimeUrls: { 'worker-project': runtimeUrl, 'other-project': 'http://remote.test' },
    lifecycle: { phase: 'ready', userId: account.id, runtimeUrl },
  } });
}
setHost();
// Establish the real stream connection before seeding history: connect() clears
// records retained from a previous endpoint. The driver owns this local socket.
desktopStreamRegistry.setLocalRuntimeUrl(runtimeUrl);
await desktopStreamRegistry.openChat({ workspaceId, chatId, runtimeUrl });
// The retained worker pane represents a chat that was opened before navigating
// to Coordinator. Join its real room so archival can prove it releases it.
await desktopStreamRegistry.openChat({ workspaceId: 'worker-project', chatId: 'worker-chat', runtimeUrl });
desktopStreamRegistry.hydrateFromRecord({ workspaceId, chatId, runtimeUrl }, record);
testWindow.managerDesktopState({ experimentalFeatures: { ...DEFAULT_EXPERIMENTAL_FEATURES, manager_thread: true } });
useRendererPreferencesStore.setState({ defaults: { ...DEFAULT_DEFAULTS, llmId: 'model-a', mode: 'edit' } });
useChatStreamStore.getState().hydrateFromStreamState(workspaceId, chatId, {
  ...EMPTY_STREAM_STATE, chat: record,
  messages: [{ id: 'answer', role: 'assistant', content: 'Coordinator ready.', contentParts: [{ type: 'text', content: 'Coordinator ready.' }] }],
});
useChatStreamStore.getState().markHydrationReady(workspaceId, chatId);
await useUnreadChatsStore.getState().setUserId(user.id);
const bus = createNotificationBus();
registerActivityStoreConsumer(bus);
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const panels = [{ id: 'worker-pane' }, { id: 'other-pane' }];
const dock = {
  get panels() { return panels; },
  getPanel: (id: string) => panels.find(panel => panel.id === id),
  removePanel: (panel: typeof panels[number]) => panels.splice(panels.indexOf(panel), 1),
} as unknown as DockviewApi;
registerRootDock(dock);
setPaneState('worker-pane', { workspaceId: 'worker-project', chatId: 'worker-chat' });
setPaneState('other-pane', { workspaceId: 'other-project', chatId: 'other-chat' });
// Persisted state without a mounted pane is not an archive-refresh target.
setPaneState('stale-pane', { workspaceId: 'worker-project', chatId: 'stale-chat' });
updateRootDock(dock, ['worker-project', 'other-project'], true);
syncOpenedChats();
useChatUiStore.getState().setComposerDraft('worker-project', 'worker-chat', 'unfinished draft');
function HiddenDock() {
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  useEffect(() => {
    const touchHiddenDock = () => setWorkspaces(['new-project']);
    testWindow.touchHiddenDock = touchHiddenDock;
    return () => {
      if (testWindow.touchHiddenDock === touchHiddenDock) delete testWindow.touchHiddenDock;
    };
  }, []);
  return <div hidden><ChatDock spaceId="hidden-space" visible={false} workspaceIds={workspaces} /></div>;
}
const rootRoute = createRootRoute({ component: () => <><ManagerFeatureBridge /><HiddenDock /><Outlet /></> });
const managerRoute = createRoute({ getParentRoute: () => rootRoute, path: '/manager/', component: ManagerPage });
const workerRoute = createRoute({ getParentRoute: () => rootRoute, path: '/worker', component: () => <div>Worker route</div> });
const router = createRouter({ routeTree: rootRoute.addChildren([managerRoute, workerRoute]), history: createMemoryHistory({ initialEntries: ['/worker'] }) });
const coordinatorTest = {
  calls, record: () => record, active: () => ({ workspaceId: useActiveChatStore.getState().workspaceId, chatId: useActiveChatStore.getState().chatId }),
  unread: () => isChatActivityUnread(useUnreadChatsStore.getState().activities[chatId]),
  completedId: () => useUnreadChatsStore.getState().activities[chatId]?.lastCompletedId,
  complete: (id: string) => bus.publish({ type: 'turn.completed', id, occurredAt: Date.now(), workspaceId, chatId, chatTitle: 'Space Assistant' }),
  navigate: async (to: string) => {
    updateRootDock(dock, ['worker-project', 'other-project'], to === '/worker');
    if (to === '/manager/') useActiveChatStore.getState().setActive(null, null);
    syncOpenedChats();
    await router.navigate({ to });
  },
  panes: () => Object.keys(getAllPaneStates()),
  panels: () => panels.map(panel => panel.id),
  draft: () => useChatUiStore.getState().getComposerDraft('worker-project', 'worker-chat'),
  opened: () => [...useActiveChatStore.getState().openedChatKeys],
  archive: (hold = false) => {
    archived = true; holdArchive = hold;
    useChatStreamStore.setState({ statusByChatId: { [`${workspaceId}\u001f${chatId}`]: 'streaming' } });
    useChatStreamStore.setState({ statusByChatId: { [`${workspaceId}\u001f${chatId}`]: 'done' } });
  },
  releaseArchive: () => resolveArchive?.(),
  account: () => setHost({ id: 'replacement-user', email: 'replacement@example.com' }),
};
testWindow.coordinatorTest = coordinatorTest;
await i18next.use(initReactI18next).init({ lng: 'en', fallbackLng: 'en', resources: { en: { chat: chatCopy, sidebar: sidebarCopy, errors: errorsCopy } }, interpolation: { escapeValue: false } });
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={client}><TooltipProvider><SpaceProvider><SidebarProvider><RouterProvider router={router} /></SidebarProvider></SpaceProvider></TooltipProvider></QueryClientProvider>,
);
