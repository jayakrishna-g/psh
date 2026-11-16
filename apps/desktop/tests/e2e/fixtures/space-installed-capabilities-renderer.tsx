import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import chat from '../../../../../packages/localization/renderer/en/chat.json';
import '../../../src/renderer/src/globals.css';
import { SpaceProvider, useActiveSpace } from '../../../src/renderer/src/providers/space-provider';
import { useScopedMcpServers } from '../../../src/renderer/src/features/chat/hooks/use-scoped-mcp-servers';
import { useInstalledSkills } from '../../../src/renderer/src/features/chat/hooks/use-installed-skills';
import { useInstalledPrompts } from '../../../src/renderer/src/features/chat/hooks/use-installed-prompts';
import { ToolsSkillsDialog } from '../../../src/renderer/src/features/chat/components/tools-skills-dialog';
import type { SpaceSummary, SpacesSnapshot } from '../../../src/shared/space-types';
import { useStoreLlms } from '../../../src/renderer/src/features/chat/hooks/use-llm-registry';
import { ConversationSurfaceVisibility } from '../../../src/renderer/src/chat-dock/conversation-visibility';
import { useInstallMutation } from '../../../src/renderer/src/features/marketplace/hooks/use-install-mutation';

let account: string | null = 'alice';
void i18next.use(initReactI18next).init({ lng: 'en', initImmediate: false, resources: { en: { chat } } });
const local: SpaceSummary = {
  id: 'space_local', kind: 'local', name: 'This Mac', icon: 'monitor', color: '#66c2e9', isActive: true,
  status: 'connected', connected: true, runtimeUrl: 'http://local.test', runtimeTransportToken: null,
  generation: 1, hostId: null, workspaceIds: ['local-project'], lastActiveWorkspaceId: null,
  error: null, failure: null, connection: null,
};
let snapshot: SpacesSnapshot = { activeSpaceId: local.id, spaces: [local, {
  ...local, id: 'space_remote', kind: 'ssh', name: 'Build', isActive: false, runtimeUrl: 'http://remote.test',
  hostId: 'build', workspaceIds: ['remote-project', 'other-project'], connection: { host: 'build.test', user: 'dev', port: 22 },
}] };
const spaceListeners = new Set<(value: SpacesSnapshot) => void>();
const hostListeners = new Set<() => void>();
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const calls: Array<{ url: string; account: string | null }> = [];
const held: Array<() => void> = [];
let holdReads = false;
let failReads = false;
const toggles: unknown[] = [];
const publish = () => spaceListeners.forEach(listener => listener(structuredClone(snapshot)));
// Control the real QueryObserver interval without waiting 30 wall-clock seconds.
const originalInterval = window.setInterval.bind(window);
const originalClearInterval = window.clearInterval.bind(window);
const modelIntervals = new Map<number, () => void>();
let intervalId = -1;
window.setInterval = ((handler: TimerHandler, ms?: number, ...args: any[]) => {
  if (ms !== 30_000 || typeof handler !== 'function') return originalInterval(handler, ms, ...args);
  const id = intervalId--;
  modelIntervals.set(id, () => handler(...args));
  return id;
}) as typeof window.setInterval;
window.clearInterval = id => { if (!modelIntervals.delete(Number(id))) originalClearInterval(id); };
Object.assign(window, {
  inventoryTest: {
    calls, toggles, account: () => account,
    pollModels: () => { focusManager.setFocused(true); Array.from(modelIntervals.values()).forEach(tick => tick()); },
    host: () => ({ user: account ? { id: account } : null, runtimeUrl: local.runtimeUrl, runtimeStatus: 'ready', runtimeError: null }),
    cache: () => client.getQueryCache().getAll().map(query => ({ key: query.queryKey, data: query.state.data, status: query.state.status })),
    subscribeHost: (listener: () => void) => { hostListeners.add(listener); return () => hostListeners.delete(listener); },
    accountAs: (id: string | null) => { account = id; if (!id) client.clear(); else publish(); hostListeners.forEach(listener => listener()); },
    hold: () => { holdReads = true; }, pending: () => held.length,
    release: () => { holdReads = false; held.splice(0).forEach(release => release()); },
    fail: (value: boolean) => { failReads = value; },
    remote: (url: string | null) => {
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id !== 'space_remote' ? space : {
        ...space, runtimeUrl: url, connected: !!url, status: url ? 'connected' : 'idle', generation: space.generation + 1,
      }) }; publish();
    },
    removeProject: () => {
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id !== 'space_remote' ? space : { ...space, workspaceIds: [] }) }; publish();
    },
  },
  electronAPI: {
    listSpaces: async () => structuredClone(snapshot),
    onSpacesChanged: (listener: (value: SpacesSnapshot) => void) => { spaceListeners.add(listener); return () => spaceListeners.delete(listener); },
    activateSpace: async (id: string) => {
      snapshot = { ...snapshot, activeSpaceId: id }; publish();
      return { activated: true, snapshot: structuredClone(snapshot), endpoint: null };
    },
  },
});
window.fetch = async (input, init) => {
  const url = new URL(new Request(input, init).url);
  calls.push({ url: url.href, account });
  const label = `${account}:${url.hostname}`;
  if (url.pathname === '/api/skills/install') return Response.json({ installed_path: '/skills/acknowledged' });
  if (holdReads) await new Promise<void>(resolve => held.push(resolve));
  if (failReads) return Response.json({ detail: 'Fixture inventory unavailable' }, { status: 400 });
  if (url.pathname === '/llm/v1/models') return Response.json({ data: [{ id: 'test-model', name: 'Test model', object: 'model' }] });
  if (url.pathname.startsWith('/api/mcp/config')) {
    const alias = url.pathname.endsWith('/global') ? `${label}:global` : `${label}:${url.searchParams.get('workspace_root')}`;
    return Response.json({ mcp_servers: { [alias]: { env: { TOKEN: 'MCP_TEST_SECRET' } }, shared: { headers: { Authorization: 'MCP_TEST_SECRET' } } },
      runtime_mcp_servers: [{ server_id: 'runtime-tool', display_name: `${label}:default`, runtime_managed: true, env: { TOKEN: 'MCP_TEST_SECRET' } }] });
  }
  if (url.pathname === '/api/skills') return Response.json([{ name: `${label}:${url.searchParams.get('workspace_id') ?? 'global'}`, description: 'Installed skill', scope: url.searchParams.has('workspace_id') ? 'workspace' : 'global', source_path: '/skills/demo', secret_extension: 'MCP_TEST_SECRET' }]);
  if (url.pathname === '/api/prompts') return Response.json([{ name: `${label}:${url.searchParams.get('workspace_id')}`, description: 'Installed prompt', argument_hint: 'file', secret_extension: 'MCP_TEST_SECRET' }]);
  throw new Error(`Unexpected inventory request: ${url.href}`);
};

function Panel({ retained = false }: { retained?: boolean }) {
  const { activeSpace, spaces } = useActiveSpace();
  const [project, setProject] = useState('remote-project');
  const [projectless, setProjectless] = useState(false);
  const workspaceId = projectless ? undefined : retained ? project : activeSpace.workspaceIds[0];
  const owner = projectless ? activeSpace : spaces.find(space => workspaceId && space.workspaceIds.includes(workspaceId));
  const [open, setOpen] = useState(false);
  const root = projectless ? null : workspaceId === 'other-project' ? '/other' : retained ? '/remote' : '/local';
  const url = owner?.runtimeUrl ?? null;
  const servers = useScopedMcpServers(url, root, workspaceId);
  const skills = useInstalledSkills(url, workspaceId);
  const prompts = useInstalledPrompts(url, workspaceId);
  const install = useInstallMutation({ runtimeUrl: url, workspaceId: workspaceId ?? null, workspaceRoot: root,
    messages: { runtimeNotConnected: 'Offline', noActiveWorkspace: 'No project', missingInstallReference: 'Missing reference',
      runtimeManagedMcpServer: 'Managed server', mcpConfigurationRequired: 'Missing configuration' } });
  return <section data-panel={retained ? 'retained' : 'active'}>
    <output data-ready>{String(servers.canUseServers && skills.canUseSkills && prompts.canUsePrompts)}</output>
    <output data-servers>{servers.servers.filter(server => !server.shadowed).map(server => server.displayName).join(',')}</output>
    <output data-skills>{(skills.presentationData ?? skills.data ?? []).map(skill => skill.name).join(',')}</output>
    <output data-prompts>{(prompts.presentationData ?? prompts.data ?? []).map(prompt => prompt.name).join(',')}</output>
    <output data-selectable-skills>{(skills.data ?? []).length}</output>
    <output data-selectable-prompts>{(prompts.data ?? []).length}</output>
    <output data-error>{String(!!servers.error || skills.isError || prompts.isError)}</output>
    <button onClick={() => { void servers.refresh?.(); void skills.refresh?.(); void prompts.refresh?.(); }}>Refresh</button>
    <button onClick={() => setProject(project === 'remote-project' ? 'other-project' : 'remote-project')}>Project</button>
    <button onClick={() => setOpen(true)}>Tools</button>
    <button onClick={() => setProjectless(value => !value)}>Projectless</button>
    <button onClick={() => install.mutate({ destination: 'global', target: { kind: 'skill', item: {
      id: 'acknowledged', item_id: 'skills/acknowledged', display_name: 'Acknowledged skill', description: 'Installed now',
      source: 'fixture', installable: true,
    } as any } })}>Install</button>
    <ToolsSkillsDialog open={open} onOpenChange={setOpen} chat={{ chat_id: 'inventory-chat', workspace_id: workspaceId, workspace_root: root, local_tools: [] } as any}
      runtimeUrl={url} resolved={null} mcpServers={[]}
      disabledServerIds={[]} onToggleServer={(key, checked) => toggles.push({ key, checked })} />
  </section>;
}
function ModelProbe() { const query = useStoreLlms(); return <output data-model-ready>{String(query.canUseLlms)}</output>; }
function App() {
  const { activateSpace, isReady } = useActiveSpace();
  const [modelVisible, setModelVisible] = useState<boolean | null>(null);
  Object.assign((window as any).inventoryTest, { modelView: setModelVisible });
  return <><nav><button onClick={() => void activateSpace('space_local')}>This Mac</button><button onClick={() => void activateSpace('space_remote')}>Build</button></nav>
    {modelVisible !== null && <ConversationSurfaceVisibility visible={modelVisible}><ModelProbe /></ConversationSurfaceVisibility>}
    {isReady && <><Panel /><Panel retained /></>}</>;
}
const router = createRouter({ routeTree: createRootRoute({ component: App }), history: createMemoryHistory({ initialEntries: ['/'] }) });
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={client}><SpaceProvider><RouterProvider router={router} /></SpaceProvider></QueryClientProvider>);
