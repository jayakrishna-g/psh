import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import common from '../../../../../packages/localization/renderer/en/common.json';
import { SpaceProvider } from '../../../src/renderer/src/providers/space-provider';
import { SpaceNavigationProvider, useSpaceNavigation } from '../../../src/renderer/src/features/spaces/SpaceNavigationProvider';
import { useSpaceActionOwner } from '../../../src/renderer/src/features/spaces/use-space-action-owner';
import { MrActionsBar } from '../../../src/renderer/src/features/mr-hub/components/MrActionsBar';
import type { SpacesSnapshot } from '../../../src/shared/space-types';
import '../../../src/renderer/src/globals.css';

void i18next.use(initReactI18next).init({ lng: 'en', initImmediate: false, resources: { en: { common } } });
const snapshot: SpacesSnapshot = { activeSpaceId: 'space_local', spaces: [{
  id: 'space_local', kind: 'local', name: 'This Mac', icon: 'monitor', color: '#66c2e9',
  isActive: true, status: 'connected', connected: true, runtimeUrl: 'http://local.test', runtimeTransportToken: null,
  generation: 1, hostId: null, workspaceIds: [], lastActiveWorkspaceId: null, error: null, failure: null, connection: null,
}] };
const writes: Array<{ path: string; body: unknown }> = [];
const replies: Array<() => void> = [];
let holdReplies = true;
let activations = 0;
Object.assign(window, {
  headTest: {
    writes, activations: () => activations, pendingReplies: () => replies.length,
    releaseReplies: () => { holdReplies = false; replies.splice(0).forEach(resolve => resolve()); },
  },
  electronAPI: {
    listSpaces: async () => structuredClone(snapshot),
    activateSpace: async () => { activations += 1; return { activated: true, snapshot: structuredClone(snapshot), endpoint: null }; },
    onSpacesChanged: () => () => {}, onSshBootstrapProgress: () => () => {}, onSshHostStateChanged: () => () => {},
  },
});
window.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (request.method === 'POST') {
    const body = await request.text();
    writes.push({ path: url.pathname, body: body ? JSON.parse(body) : null });
    return Response.json(url.pathname.endsWith('/merge') ? { state: 'merged' } : { id: 99 });
  }
  if (url.pathname.endsWith('/gitlab/status')) return Response.json({ connected: true, username: 'alice', gitlab_url: 'https://gitlab.test' });
  if (url.pathname.endsWith('/approvals')) return Response.json({ approvals_left: 0, approvals_required: 1, approved_by: [{ user: { id: 1, username: 'alice' } }] });
  if (url.pathname.endsWith('/discussions')) {
    if (holdReplies) await new Promise<void>(resolve => replies.push(resolve));
    return Response.json({ items: [] });
  }
  throw new Error(`Unexpected fixture request: ${url.pathname}`);
};

function Actions() {
  const [sha, setHead] = useState('sha-1');
  Object.assign((window as any).headTest, { setHead });
  return <><output data-reviewed-head>{sha}</output><MrActionsBar onOpenBuild={() => {}} mr={{
    id: 10, iid: 1, project_id: 5, title: 'Review', description: '', state: 'opened', sha,
    web_url: 'https://gitlab.test/team/repo/-/merge_requests/1', source_branch: 'fix', target_branch: 'master',
    created_at: '', updated_at: '',
  }} /></>;
}
// Like a sidebar worktree operation, this owner stays mounted across page changes.
function PendingProjectAction() {
  const owner = useSpaceActionOwner(['fixture-project-action']);
  const { selectSpace } = useSpaceNavigation();
  const [status, setStatus] = useState('Idle');
  Object.assign((window as any).headTest, {
    startProject: () => {
      const lease = owner.capture();
      setStatus('Creating');
      (window as any).headTest.finishProject = () => { if (lease.isCurrent()) setStatus('Created'); };
      (window as any).headTest.projectOwnerCurrent = lease.isCurrent;
    },
    navigateCurrent: (href = '/marketplace', aborted = false) => {
      const signal = aborted ? AbortSignal.abort() : undefined;
      return selectSpace('space_local', signal, { href, replace: true });
    },
  });
  return <output data-project-action>{status}</output>;
}
const root = createRootRoute({ component: () => <SpaceProvider><SpaceNavigationProvider><PendingProjectAction /><Outlet /></SpaceNavigationProvider></SpaceProvider> });
const page = createRoute({ getParentRoute: () => root, path: '/mr-hub', component: Actions });
const marketplace = createRoute({ getParentRoute: () => root, path: '/marketplace', component: () => <div>Marketplace</div> });
const router = createRouter({ routeTree: root.addChildren([page, marketplace]), history: createMemoryHistory({ initialEntries: ['/mr-hub'] }) });
Object.assign((window as any).headTest, { href: () => router.state.location.href });
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>);
