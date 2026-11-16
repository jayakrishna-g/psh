import React, { createContext, useContext, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import common from '../../../../../packages/localization/renderer/en/common.json';
import sidebar from '../../../../../packages/localization/renderer/en/sidebar.json';
import { SpaceProvider, useActiveSpace } from '../../../src/renderer/src/providers/space-provider';
import {
  SpaceNavigationProvider,
  useSpaceNavigation,
} from '../../../src/renderer/src/features/spaces/SpaceNavigationProvider';
import { WorkspaceMrAction } from '../../../src/renderer/src/features/mr-hub/components/WorkspaceMrAction';
import { useSpaceActionOwner } from '../../../src/renderer/src/features/spaces/use-space-action-owner';
import { resetSpaceIntegrationCache } from '../../../src/renderer/src/lib/space-integration-cache';
import { TooltipProvider } from '../../../src/renderer/src/ui/tooltip';
import { PageHeader } from '../../../src/renderer/src/ui/page-header';
import { ChatProvider, useChatActions } from '../../../src/renderer/src/providers/chat-provider';
import { DesktopTitleBar } from '../../../src/renderer/src/shell/DesktopTitleBar';
import { DesktopTitleBarSlotProvider, useDesktopTitleBarSlot } from '../../../src/renderer/src/shell/desktop-titlebar-slot';
import type { SpaceSummary, SpacesSnapshot } from '../../../src/shared/space-types';
import '../../../src/renderer/src/globals.css';

void i18next
  .use(initReactI18next)
  .init({ lng: 'en', initImmediate: false, resources: { en: { common, sidebar } } });
const client = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});
const customTitleBar = location.hash === '#custom-titlebar';
const PageScope = createContext<string | null>(null);
function HeaderTitle() {
  return <span data-header-page-scope>{useContext(PageScope) ?? 'missing page owner'}</span>;
}
function HeaderChatAction() {
  const actions = useChatActions();
  return <span data-header-chat-context={typeof actions.respondToElicitation === 'function'} />;
}
const local: SpaceSummary = {
  id: 'space_local',
  name: 'This Mac',
  kind: 'local',
  icon: 'monitor',
  color: '#66c2e9',
  isActive: false,
  status: 'connected',
  connected: true,
  runtimeUrl: 'http://local.test',
  runtimeTransportToken: null,
  generation: 1,
  hostId: null,
  workspaceIds: ['local-project'],
  lastActiveWorkspaceId: 'local-project',
  error: null,
  failure: null,
  connection: null,
};
let snapshot: SpacesSnapshot = {
  activeSpaceId: 'space_remote',
  spaces: [
    local,
    {
      ...local,
      id: 'space_remote',
      name: 'Build',
      kind: 'ssh',
      isActive: true,
      runtimeUrl: 'http://remote.test',
      hostId: 'remote',
      workspaceIds: ['remote-project'],
      lastActiveWorkspaceId: 'remote-project',
      connection: { host: 'build.test', user: 'dev', port: 22 },
    },
  ],
};
const listeners = new Set<(value: SpacesSnapshot) => void>();
const accountListeners = new Set<() => void>();
let account = 'alice';
let branch = 'feature';
let connected = true;
let existing = false;
let fail = '';
const holds = new Set<string>();
const replies: Array<{ kind: string; resolve: () => void }> = [];
const calls: Array<{ kind: string; url: string; account: string; body?: unknown }> = [];
const unexpected: string[] = [];
const publish = () => listeners.forEach((listener) => listener(structuredClone(snapshot)));
const spaceFor = (workspaceId: string) =>
  snapshot.spaces.find((space) => space.workspaceIds.includes(workspaceId));
const identity = () => ({
  workspaceId: 'fixture',
  workspaceRoot: '/repo',
  isRepository: true,
  branch,
  detached: false,
  head: 'sha',
  remotes: [
    {
      name: 'origin',
      url: 'https://gitlab.test/team/repo.git',
      host: 'gitlab.test',
      projectPath: 'team/repo',
    },
  ],
});
async function operation(kind: string, url: string, body?: unknown) {
  const actor = account;
  calls.push({ kind, url, account: actor, body });
  if (holds.has(kind)) await new Promise<void>((resolve) => replies.push({ kind, resolve }));
  if (fail === kind) throw new Error(kind + ' unavailable');
  const mr = {
    id: 10,
    iid: 1,
    project_id: 5,
    title: actor + ' private review',
    state: 'opened',
    source_branch: branch,
    target_branch: 'master',
    web_url: 'https://gitlab.test/team/repo/-/merge_requests/1',
    created_at: '',
    updated_at: '2026-09-28',
    description: '',
  };
  switch (kind) {
    case 'identity':
      return identity();
    case 'status':
      return { branch, hasUpstream: false, ahead: 1, behind: 0, is_repo: true, files: [] };
    case 'log':
      return [{ sha: 'sha', message: actor + ' commit title', author: actor, date: '' }];
    case 'push':
      return undefined;
    case 'gitlab':
      return { connected, username: actor, gitlab_url: 'https://gitlab.test' };
    case 'lookup':
      return { items: existing ? [mr] : [], count: existing ? 1 : 0 };
    case 'project':
      return { id: 5, name: 'repo', path_with_namespace: 'team/repo', default_branch: 'master' };
    case 'create':
      return mr;
    default:
      throw new Error('Unknown operation: ' + kind);
  }
}
Object.assign(window, {
  workspaceMr: {
    calls,
    unexpected,
    account: () => account,
    subscribeAccount: (listener: () => void) => {
      accountListeners.add(listener);
      return () => accountListeners.delete(listener);
    },
    login: (value: string, notify = true) => {
      account = value;
      if (notify) accountListeners.forEach((listener) => listener());
    },
    runtime: (workspaceId: string) => spaceFor(workspaceId)?.runtimeUrl ?? null,
    hold: (kind: string) => holds.add(kind),
    pending: (kind: string) => replies.filter((reply) => reply.kind === kind).length,
    release: (kind: string) => {
      holds.delete(kind);
      replies
        .filter((reply) => reply.kind === kind)
        .forEach((reply) => {
          replies.splice(replies.indexOf(reply), 1);
          reply.resolve();
        });
    },
    fail: (kind: string) => {
      fail = kind;
    },
    branch: (value: string) => {
      branch = value;
    },
    existing: (value: boolean) => {
      existing = value;
    },
    invalidate: () => client.invalidateQueries({ queryKey: ['workspace-mr-lookup'] }),
    rotate: () =>
      resetSpaceIntegrationCache(client, {
        accountId: account,
        spaceId: snapshot.activeSpaceId,
        service: 'gitlab',
      }),
    remote: (url: string | null) => {
      snapshot = {
        ...snapshot,
        spaces: snapshot.spaces.map((space) =>
          space.kind === 'local'
            ? space
            : {
                ...space,
                runtimeUrl: url,
                generation: space.generation + 1,
                connected: !!url,
                status: url ? 'connected' : 'idle',
              },
        ),
      };
      publish();
    },
    removeProject: () => {
      snapshot = {
        ...snapshot,
        spaces: snapshot.spaces.map((space) =>
          space.kind === 'local' ? space : { ...space, workspaceIds: [] },
        ),
      };
      publish();
    },
    restoreProject: () => {
      snapshot = {
        ...snapshot,
        spaces: snapshot.spaces.map((space) =>
          space.kind === 'local' ? space : { ...space, workspaceIds: ['remote-project'] },
        ),
      };
      publish();
    },
    href: () => router.state.location.href,
  },
  electronAPI: {
    windowKind: 'main',
    platform: 'win32',
    customTitleBar,
    isWindowMaximized: async () => false,
    onWindowMaximizedChange: () => () => {},
    listSpaces: async () => structuredClone(snapshot),
    onSpacesChanged: (listener: (value: SpacesSnapshot) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    activateSpace: async (id: string) => {
      snapshot = {
        ...snapshot,
        activeSpaceId: id,
        spaces: snapshot.spaces.map((space) => ({ ...space, isActive: space.id === id })),
      };
      publish();
      return { activated: true, snapshot, endpoint: null };
    },
    // Compatibility boundary for the old implementation, removed by the migration.
    refreshWorkspaceGitIdentity: (id: string) => operation('identity', 'ipc:' + id),
    gitStatus: (id: string) => operation('status', 'ipc:' + id),
    gitLog: (id: string) => operation('log', 'ipc:' + id),
    gitPush: (id: string, body: unknown) => operation('push', 'ipc:' + id, body),
  },
});
window.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const git = /\/api\/workspaces\/[^/]+\/git\/(identity|status|log|push)$/.exec(url.pathname)?.[1];
  const kind =
    git ??
    (url.pathname.endsWith('/gitlab/status')
      ? 'gitlab'
      : url.pathname.endsWith('/mr/by-source')
        ? 'lookup'
        : url.pathname.endsWith('/gitlab/project')
          ? 'project'
          : url.pathname.endsWith('/mr') && request.method === 'POST'
            ? 'create'
            : null);
  if (!kind) {
    unexpected.push(url.href);
    throw new Error('Unexpected request: ' + url.href);
  }
  try {
    const result = await operation(
      kind,
      url.href,
      request.method === 'POST' ? await request.json() : undefined,
    );
    return result === undefined ? new Response(null, { status: 204 }) : Response.json(result);
  } catch (error) {
    return Response.json({ detail: String(error) }, { status: 400 });
  }
};
function Shell() {
  const { selectSpace } = useSpaceNavigation();
  const { activeSpace, isReady } = useActiveSpace();
  const action = useSpaceActionOwner(['fixture-action']);
  const [shown, setShown] = useState(true);
  const [settings, setSettings] = useState(false);
  const slot = useMemo(() => customTitleBar ? {
    title: <HeaderTitle />,
    titleLabel: 'Project chat',
    right: isReady && shown ? <>
      <WorkspaceMrAction workspaceId={activeSpace.id === 'space_local' ? 'local-project' : 'remote-project'} />
      <HeaderChatAction />
    </> : null,
  } : null, [activeSpace.id, isReady, shown]);
  const titlebarContent = useDesktopTitleBarSlot(slot);
  Object.assign((window as any).workspaceMr, { show: setShown, settings: setSettings, select: selectSpace, captureAction: action.tryCapture });
  return (
    <div className="flex h-screen flex-col gap-4 bg-background p-4 text-foreground">
      {titlebarContent}
      {settings && <PageHeader title="Settings" />}
      <nav>
        <button onClick={() => void selectSpace('space_local')}>This Mac</button>
        <button onClick={() => void selectSpace('space_remote')}>Build</button>
      </nav>
      <main>
        {!customTitleBar && isReady && shown && (
          <WorkspaceMrAction
            workspaceId={activeSpace.id === 'space_local' ? 'local-project' : 'remote-project'}
          />
        )}
        <Outlet />
      </main>
    </div>
  );
}
const root = createRootRoute({
  component: () => (
    <DesktopTitleBarSlotProvider>
      <DesktopTitleBar />
      <Outlet />
    </DesktopTitleBarSlotProvider>
  ),
});
const appRoute = createRoute({
  getParentRoute: () => root,
  id: '_app',
  component: () => (
    <SpaceNavigationProvider>
      <ChatProvider>
        <PageScope.Provider value="Owned project chat">
          <Shell />
        </PageScope.Provider>
      </ChatProvider>
    </SpaceNavigationProvider>
  ),
});
const fallback = createRoute({ getParentRoute: () => appRoute, path: '$', component: () => null });
const router = createRouter({
  routeTree: root.addChildren([appRoute.addChildren([fallback])]),
  history: createMemoryHistory({ initialEntries: ['/workspace/remote-project/chat/new'] }),
});
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <SpaceProvider>
          <RouterProvider router={router} />
        </SpaceProvider>
      </TooltipProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);
