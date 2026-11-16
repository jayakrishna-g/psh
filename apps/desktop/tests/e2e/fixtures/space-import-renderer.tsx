import React, { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import common from '../../../../../packages/localization/renderer/en/common.json';
import workspace from '../../../../../packages/localization/renderer/en/workspace.json';
import errors from '../../../../../packages/localization/renderer/en/errors.json';
import { SpaceProvider, useActiveSpace } from '../../../src/renderer/src/providers/space-provider';
import { SpaceNavigationProvider, useSpaceNavigation } from '../../../src/renderer/src/features/spaces/SpaceNavigationProvider';
import { Route as ImportRoute } from '../../../src/renderer/src/routes/_app/workspace/add/index';
import type { SpaceSummary, SpacesSnapshot } from '../../../src/shared/space-types';
import '../../../src/renderer/src/globals.css';

void i18next.use(initReactI18next).init({ lng: 'en', initImmediate: false, interpolation: { escapeValue: false }, resources: { en: { common, workspace, errors } } });
const local: SpaceSummary = {
  id: 'space_local', kind: 'local', name: 'This Mac', icon: 'monitor', color: '#66c2e9',
  isActive: true, status: 'connected', connected: true, runtimeUrl: 'http://local.test', runtimeTransportToken: null,
  generation: 1, hostId: null, workspaceIds: [], lastActiveWorkspaceId: null, error: null, failure: null, connection: null,
};
let snapshot: SpacesSnapshot = { activeSpaceId: local.id, spaces: [local, {
  ...local, id: 'space_remote', kind: 'ssh', name: 'Build', isActive: false, runtimeUrl: 'http://remote.test', hostId: 'remote',
  connection: { host: 'build.test', user: 'dev', port: 22 },
}] };
const listeners = new Set<(snapshot: SpacesSnapshot) => void>();
const accountListeners = new Set<() => void>();
const runtimeListeners = new Set<() => void>();
let account = 'alice';
const calls: string[] = [];
const imports: unknown[] = [];
const starterPacks: unknown[] = [];
const starterCreations: Array<() => void> = [];
const reads: Array<() => void> = [];
let holdReads = false;
let failReads = false;
let templateCategory = 'general';
let holdTemplate = false;
let failTemplates = false;
const templateReads: Array<() => void> = [];
let cloned = false;
let holdToken = false;
let releaseToken: (() => void) | null = null;
let holdImport = false;
let releaseImport: (() => void) | null = null;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const publish = () => listeners.forEach(listener => listener(structuredClone(snapshot)));
Object.assign(window, {
  importTest: {
    calls, imports, starterPacks,
    templateCategory: (category: string) => { templateCategory = category; },
    holdTemplate: () => { holdTemplate = true; },
    templatePending: () => templateReads.length,
    releaseTemplate: () => templateReads.shift()?.(),
    failTemplates: (value: boolean) => { failTemplates = value; },
    releaseStarter: () => starterCreations.shift()?.(),
    account: () => account,
    localRuntimeUrl: () => snapshot.spaces.find(space => space.kind === 'local')?.runtimeUrl ?? null,
    subscribeRuntime: (listener: () => void) => { runtimeListeners.add(listener); return () => runtimeListeners.delete(listener); },
    subscribeAccount: (listener: () => void) => { accountListeners.add(listener); return () => accountListeners.delete(listener); },
    setAccount: (value: string) => { account = value; accountListeners.forEach(listener => listener()); },
    navigate: (href: string) => router.navigate({ href }), href: () => router.state.location.href,
    cache: () => queryClient.getQueryCache().getAll().map(query => query.state.data),
    holdReads: () => { holdReads = true; }, pendingReads: () => reads.length,
    releaseReads: () => { holdReads = false; reads.splice(0).forEach(release => release()); },
    failReads: (value: boolean) => { failReads = value; },
    cloned: (value: boolean) => { cloned = value; void queryClient.invalidateQueries({ queryKey: ['git-repositories'] }); },
    failedRead: () => queryClient.getQueryCache().getAll().some(query => query.state.status === 'error'),
    holdToken: () => { holdToken = true; releaseToken = null; }, tokenPending: () => !!releaseToken,
    releaseToken: () => { holdToken = false; releaseToken?.(); },
    holdImport: () => { holdImport = true; releaseImport = null; }, importPending: () => !!releaseImport,
    releaseImport: () => { holdImport = false; releaseImport?.(); },
    local: (url: string | null) => {
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.kind !== 'local' ? space : {
        ...space, runtimeUrl: url, generation: space.generation + 1, connected: !!url, status: url ? 'connected' : 'connecting',
      }) };
      runtimeListeners.forEach(listener => listener());
      publish();
    },
    remote: (url: string | null) => {
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id !== 'space_remote' ? space : {
        ...space, runtimeUrl: url, generation: space.generation + 1, connected: !!url, status: url ? 'connected' : 'idle',
      }) };
      publish();
    },
  },
  electronAPI: {
    listSpaces: async () => structuredClone(snapshot),
    onSshBootstrapProgress: () => () => {},
    onSshHostStateChanged: () => () => {},
    readRemoteHostConnectionLog: async () => ({ content: '' }),
    onSpacesChanged: (listener: (value: SpacesSnapshot) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    activateSpace: async (id: string) => {
      snapshot = { ...snapshot, activeSpaceId: id, spaces: snapshot.spaces.map(space => ({ ...space, isActive: space.id === id })) };
      publish(); return { space: snapshot.spaces.find(space => space.id === id), snapshot };
    },
    listRemoteHosts: async () => [{ id: 'remote', connected: true, runtimeUrl: 'http://remote.test' }],
    ensureDefaultWorkspace: async (request: unknown) => {
      starterPacks.push(request);
      const workspaceId = 'starter-' + starterPacks.length;
      await new Promise<void>(resolve => starterCreations.push(resolve));
      return { workspaceId, kind: 'local', runtimeUrl: 'http://local.test' };
    },
    gitlabProjectImport: async (request: unknown) => {
      imports.push(request);
      if (holdImport) await new Promise<void>(resolve => { releaseImport = resolve; });
      return { workspaceId: 'ws_111111111111', kind: 'ssh' };
    },
  },
});
window.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  calls.push(url.href);
  const owner = account;
  const category = templateCategory;
  if (url.pathname === '/api/workspace-templates/exploration' && holdTemplate) {
    holdTemplate = false;
    await new Promise<void>(resolve => templateReads.push(resolve));
  }
  if (url.pathname.endsWith('/gitlab/token/raw')) {
    if (holdToken) await new Promise<void>(resolve => { releaseToken = resolve; });
    return Response.json({ token: 'fake-import-secret' });
  }
  if (holdReads) await new Promise<void>(resolve => reads.push(resolve));
  if (failReads) return Response.json({ detail: 'Fixture unavailable' }, { status: 400 });
  if (url.pathname.endsWith('/gitlab/status')) return Response.json({ connected: true, gitlab_url: 'https://gitlab.test' });
  if (url.pathname === '/api/workspace-templates/exploration' && failTemplates) return Response.json({ detail: 'Fixture templates unavailable' }, { status: 400 });
  if (url.pathname === '/api/workspace-templates/exploration') return Response.json({ items: [{
    category, display_name: category, description: 'A project to explore', version: '1', cached: true,
  }], stale: false });
  if (url.pathname.endsWith('/gitlab/projects')) return Response.json({ count: 1, items: [{
    id: 1, name: `${owner}: ${url.host} repository`, path_with_namespace: 'team/repo', http_url_to_repo: 'https://gitlab.test/team/repo.git',
  }] });
  if (url.pathname === '/api/git/repositories') return Response.json({ workspaces: cloned ? [{
    workspaceId: 'ws_111111111111', workspaceRoot: '/home/dev/Projects/team/repo', error: null, worktree: null,
    identity: { repositoryId: 'repo-id', root: '/home/dev/Projects/team/repo', gitCommonDir: '/home/dev/Projects/team/repo/.git',
      branch: 'master', detached: false, inspectedAt: '2026-09-25T00:00:00Z', isWorktree: false, remotes: [{
      name: 'origin', url: 'https://gitlab.test/team/repo.git', host: 'gitlab.test', projectPath: 'team/repo',
    }] },
  }] : [], repositories: [] });
  throw new Error(`Unexpected fixture request: ${url.pathname}`);
};
function Shell() {
  const { selectSpace } = useSpaceNavigation();
  const { activeSpace, isReady } = useActiveSpace();
  const currentAccount = useSyncExternalStore((window as any).importTest.subscribeAccount, () => account);
  return <div className="flex h-screen flex-col bg-background text-foreground">
    <nav className="flex gap-4 p-3"><button onClick={() => void selectSpace('space_local')}>This Mac</button><button onClick={() => void selectSpace('space_remote')}>Build</button><output>{currentAccount} / {activeSpace.name}</output></nav>
    <main className="min-h-0 flex-1">{isReady && <Outlet />}</main>
  </div>;
}
const root = createRootRoute({ component: () => <SpaceNavigationProvider><Shell /></SpaceNavigationProvider> });
const app = createRoute({ getParentRoute: () => root, id: '_app' });
const importRoute = createRoute({ getParentRoute: () => app, path: '/workspace/add/', validateSearch: ImportRoute.options.validateSearch, component: ImportRoute.options.component });
const fallback = createRoute({ getParentRoute: () => app, path: '$', component: () => <p>Other page</p> });
const router = createRouter({ routeTree: root.addChildren([app.addChildren([importRoute, fallback])]), history: createMemoryHistory({ initialEntries: ['/workspace/add?step=gitlab'] }) });
createRoot(document.getElementById('root')!).render(<React.StrictMode><QueryClientProvider client={queryClient}><SpaceProvider><RouterProvider router={router} /></SpaceProvider></QueryClientProvider></React.StrictMode>);
