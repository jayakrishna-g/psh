import React, { useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { FileTree as FileTreeModel } from '@pierre/trees';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider, useLocation } from '@tanstack/react-router';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import common from '../../../../../packages/localization/renderer/en/common.json';
import sidebar from '../../../../../packages/localization/renderer/en/sidebar.json';
import settings from '../../../../../packages/localization/renderer/en/settings.json';
import { SpaceProvider, useActiveSpace } from '../../../src/renderer/src/providers/space-provider';
import { SpaceNavigationProvider, useSpaceNavigation } from '../../../src/renderer/src/features/spaces/SpaceNavigationProvider';
import { MrHubPage } from '../../../src/renderer/src/features/mr-hub/components/MrHubPage';
import { MrOpenInGitlab } from '../../../src/renderer/src/features/mr-hub/components/MrOpenInGitlab';
import { MrChatPendingActionRunner } from '../../../src/renderer/src/features/mr-hub/components/MrChatPendingActionRunner';
import { MrChatSummaryFollowups } from '../../../src/renderer/src/features/mr-hub/components/MrChatSummaryFollowups';
import { MrInlineCommentComposer } from '../../../src/renderer/src/features/mr-hub/components/MrInlineCommentComposer';
import { ConversationSurfaceVisibility } from '../../../src/renderer/src/chat-dock/conversation-visibility';
import { TooltipProvider } from '../../../src/renderer/src/ui/tooltip';
import { AppChromeThemeBridge } from '../../../src/renderer/src/shell/AppChromeThemeBridge';
import { applyMode } from '../../../src/renderer/src/lib/themes';
import { resetSpaceIntegrationCache } from '../../../src/renderer/src/lib/space-integration-cache';
import type { SpaceSummary, SpacesSnapshot } from '../../../src/shared/space-types';
import '../../../src/renderer/src/globals.css';

void i18next.use(initReactI18next).init({ lng: 'en', initImmediate: false, interpolation: { escapeValue: false }, resources: { en: { common, sidebar, settings } } });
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
const chatVisibilityListeners = new Set<() => void>();
const gitlabInstanceListeners = new Set<() => void>();
const gitlabInstances = new Map<string, string>();
let chatVisible = true;
const calls: string[] = [];
const writes: string[] = [];
const reads: Array<() => void> = [];
const replies: Array<() => void> = [];
const inlinePosts: Array<(fail: boolean) => void> = [];
const inlineRequests: Array<{ url: string; body: unknown }> = [];
const directRequests: Array<{ url: string; method: string; body: unknown }> = [];
const directWrites: Array<(fail: boolean) => void> = [];
let holdDirectWrites = false;
const tokens: Array<() => void> = [];
const checkoutStarts: unknown[] = [];
const checkoutRemovals: unknown[] = [];
const checkouts: Array<() => void> = [];
const attachments: Array<() => void> = [];
const chatCreations: Array<() => void> = [];
const projects: unknown[] = [];
const hydrations: unknown[] = [];
const sent: Array<{ target: unknown; prompt: string }> = [];
const ownedChats = new Map<string, object[]>();
let discoverCheckout = false;
let holdAttachment = false;
let holdChatCreation = false;
let failChatLookup = false;
let failPipeline = false;
let pipelineId = 1;
let pipelineRevision = 0;
let extraPipelineFailure = false;
let account = 'alice';
let hold = false;
let holdApprovals = false;
let holdToken = false;
let holdCheckout = false;
let fail = false;
let failTransient = false;
let gitlabConnected = true;
let approvalGranted = true;
let changedFiles = ['example.txt'];
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
let treeCleanups = 0;
const cleanUpTree = FileTreeModel.prototype.cleanUp;
FileTreeModel.prototype.cleanUp = function () { treeCleanups += 1; return cleanUpTree.call(this); };
const publish = () => listeners.forEach(listener => listener(structuredClone(snapshot)));
Object.assign(window, {
  mrTest: {
    calls, writes, checkoutStarts, checkoutRemovals, projects, hydrations, sent, inlineRequests, directRequests,
    inlinePosted: 0,
    holdDirectWrites: () => { holdDirectWrites = true; },
    pendingDirectWrites: () => directWrites.length,
    releaseDirectWrites: (fail = false) => { holdDirectWrites = false; directWrites.splice(0).forEach(release => release(fail)); },
    pendingInline: () => inlinePosts.length,
    releaseInline: (fail = false) => inlinePosts.splice(0).forEach(release => release(fail)),
    setChatVisible: (value: boolean) => { chatVisible = value; chatVisibilityListeners.forEach(listener => listener()); },
    discoverCheckout: () => { discoverCheckout = true; },
    holdAttachment: () => { holdAttachment = true; }, pendingAttachments: () => attachments.length,
    releaseAttachments: () => { holdAttachment = false; attachments.splice(0).forEach(release => release()); },
    holdChatCreation: () => { holdChatCreation = true; }, pendingChatCreations: () => chatCreations.length,
    releaseChatCreations: () => { holdChatCreation = false; chatCreations.splice(0).forEach(release => release()); },
    failChatLookup: (value: boolean) => { failChatLookup = value; },
    failPipeline: (value: boolean) => { failPipeline = value; },
    advancePipeline: (id = pipelineId) => { pipelineId = id; pipelineRevision += 1; },
    extraPipelineFailure: (value: boolean) => { extraPipelineFailure = value; pipelineRevision += 1; },
    holdToken: () => { holdToken = true; }, pendingTokens: () => tokens.length,
    releaseTokens: () => { holdToken = false; tokens.splice(0).forEach(release => release()); },
    holdCheckout: () => { holdCheckout = true; }, pendingCheckouts: () => checkouts.length,
    releaseCheckouts: () => { holdCheckout = false; checkouts.splice(0).forEach(release => release()); },
    remoteOwner: () => { const space = snapshot.spaces.find(space => space.kind === 'ssh')!; return { accountId: account, runtimeUrl: space.runtimeUrl, generation: space.generation }; },
    theme: applyMode,
    account: () => account,
    subscribeAccount: (listener: () => void) => { accountListeners.add(listener); return () => accountListeners.delete(listener); },
    setAccount: (value: string) => { account = value; accountListeners.forEach(listener => listener()); },
    setGitlabConnected: (value: boolean) => {
      gitlabConnected = value;
      void queryClient.invalidateQueries({ queryKey: ['mr-hub', 'gitlab-status'] });
    },
    setApproval: (value: boolean) => {
      approvalGranted = value;
      void queryClient.invalidateQueries({ queryKey: ['mr-hub', 'approvals'] });
    },
    retireGitlabIdentity: (spaceId = snapshot.activeSpaceId) => resetSpaceIntegrationCache(queryClient, { accountId: account, spaceId, service: 'gitlab' }),
    retireHarnessIdentity: () => resetSpaceIntegrationCache(queryClient, { accountId: account, spaceId: snapshot.activeSpaceId, service: 'harness' }),
    setGitlabInstance: (origin: string) => {
      const space = snapshot.spaces.find(space => space.id === snapshot.activeSpaceId)!;
      gitlabInstances.set(`${account}:${new URL(space.runtimeUrl!).host}`, origin);
      void resetSpaceIntegrationCache(queryClient, { accountId: account, spaceId: space.id, service: 'gitlab' });
      gitlabInstanceListeners.forEach(listener => listener());
    },
    navigate: (href: string) => router.navigate({ href }), href: () => router.state.location.href,
    hold: () => { hold = true; }, pending: () => reads.length,
    holdApprovals: () => { holdApprovals = true; },
    release: () => { hold = false; holdApprovals = false; reads.splice(0).forEach(release => release()); },
    pendingReplies: () => replies.length,
    releaseReplies: () => replies.splice(0).forEach(release => release()),
    fail: (value: boolean) => { fail = value; },
    transientRefresh: (value: boolean) => {
      failTransient = value;
      return queryClient.refetchQueries({ queryKey: ['mr-hub'], type: 'active' });
    },
    setChangedFiles: (paths: string[]) => { changedFiles = paths; },
    evictChanges: () => queryClient.removeQueries({ predicate: query => query.queryKey[0] === 'mr-hub' && query.queryKey[1] === 'changes' }),
    pendingMrReads: () => queryClient.isFetching({ predicate: query => query.queryKey[0] === 'mr-hub' }),
    treeCleanups: () => treeCleanups,
    remote: (url: string | null) => {
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.kind !== 'ssh' ? space : {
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
      publish(); return { activated: true, snapshot, endpoint: null };
    },
    listRemoteHosts: async () => [],
    listLocalWorkspaces: async () => [],
    refreshWorkspaceGitIdentities: async () => ({}),
    mrCheckoutTargets: async () => [{ kind: 'ssh', hostId: 'remote', label: 'legacy-ssh-host', connected: true }],
    mrCheckoutList: async ({ hostId }: { hostId?: string }) => discoverCheckout ? [{ projectId: 5, mrIid: 1, checkoutId: 'a'.repeat(64), cloneUrl: 'https://gitlab.test/team/repo.git', cacheRepoPath: '/cache', worktreePath: hostId ? '/remote/repo' : '/local/repo', exists: true }] : [],
    initWorkspace: async (path: string) => { projects.push({ method: 'initWorkspace', path }); return { workspaceId: 'legacy-workspace' }; },
    activateWorkspace: async (workspaceId: string) => { projects.push({ method: 'activateWorkspace', workspaceId }); return { workspaceId, runtimeUrl: 'http://local.test' }; },
    mrCheckoutAttach: async (request: { owner: { runtimeUrl: string }; hostId?: string }) => {
      projects.push({ method: 'attach', ...request });
      if (holdAttachment) await new Promise<void>(resolve => attachments.push(resolve));
      const workspaceId = request.hostId ? 'remote-checkout' : 'local-checkout';
      return { workspaceId, runtimeUrl: request.owner.runtimeUrl };
    },
    mrCheckoutStart: async (request: unknown) => {
      checkoutStarts.push(request);
      if (holdCheckout) await new Promise<void>(resolve => checkouts.push(resolve));
      return { projectId: 5, mrIid: 1, cloneUrl: 'https://gitlab.test/team/repo.git', checkoutId: 'a'.repeat(64), workspaceId: 'checkout-workspace', worktreePath: '/remote/checked-out-mr', cacheRepoPath: '/remote/cache', exists: true, ref: 'refs/remotes/cairnly/mr-1', fetchedFrom: 'mr-ref', warnings: [], hostId: 'remote', remote: true };
    },
    mrCheckoutCleanup: async (request: unknown) => { checkoutRemovals.push(request); return { ok: true }; },
  },
});
window.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  calls.push(url.href);
  if (request.method !== 'GET') {
    writes.push(url.href);
    if (/\/api\/workspaces\/[^/]+\/chats$/.test(url.pathname) && request.method === 'POST') {
      const creator = account;
      const body = await request.json();
      const key = `${creator}:${url.host}`;
      const previous = ownedChats.get(key) ?? [];
      const chat = { chat_id: `${creator}-chat-${previous.length + 1}`, title: body.title, status: 'idle', is_pinned: false, composer_preferences: body.composer_preferences, metadata: {}, extra: {}, model: 'test-model', tool_count: 0, local_tools: [], warnings: [], updated_at: new Date().toISOString() };
      if (holdChatCreation) await new Promise<void>(resolve => chatCreations.push(resolve));
      ownedChats.set(key, [...previous, chat]);
      // Deliver the attachment's navigation snapshot before the chat mounts.
      // The controlled abandoned-attachment cases above do not publish it.
      const workspaceId = url.pathname.split('/')[3];
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.runtimeUrl === url.origin
        ? { ...space, workspaceIds: [...new Set([...space.workspaceIds, workspaceId])] } : space) };
      publish();
      return Response.json(chat);
    }
    if (request.method === 'POST' && url.pathname.endsWith('/discussions/thread-1/reply')) {
      await new Promise<void>(resolve => replies.push(resolve));
      return Response.json({ ok: true });
    }
    if (request.method === 'POST' && url.pathname.endsWith('/comments/inline')) {
      inlineRequests.push({ url: url.href, body: await request.json() });
      const failed = await new Promise<boolean>(resolve => inlinePosts.push(resolve));
      return failed ? Response.json({ detail: 'Could not attach comment' }, { status: 400 }) : Response.json({ ok: true });
    }
    if ((request.method === 'POST' && /\/mr\/5\/1\/(?:approve|unapprove|merge|comments)$/.test(url.pathname))
      || (request.method === 'PUT' && url.pathname.endsWith('/discussions/thread-1'))) {
      const body = await request.text();
      directRequests.push({ url: url.href, method: request.method, body: body ? JSON.parse(body) : null });
      const failed = holdDirectWrites && await new Promise<boolean>(resolve => directWrites.push(resolve));
      return failed ? Response.json({ detail: 'Review action failed' }, { status: 400 }) : Response.json({ ok: true, state: 'merged' });
    }
    throw new Error('Unexpected mutation: ' + url.href);
  }
  const owner = account;
  const gitlabInstance = gitlabInstances.get(`${owner}:${url.host}`) ?? 'https://gitlab.test';
  if (url.pathname.endsWith('/gitlab/token/raw')) {
    if (holdToken) await new Promise<void>(resolve => tokens.push(resolve));
    return Response.json({ token: 'fake-private-token' });
  }
  if (hold || (holdApprovals && url.pathname.endsWith('/approvals'))) await new Promise<void>(resolve => reads.push(resolve));
  if (fail) return Response.json({ detail: 'Fixture read failed' }, { status: 400 });
  if (failTransient) return Response.json({ detail: 'Fixture temporarily unavailable' }, { status: 503 });
  if (url.pathname.endsWith('/gitlab/status')) return Response.json({ connected: gitlabConnected, username: gitlabConnected ? owner : null, gitlab_url: gitlabInstance });
  if (url.pathname === '/api/workspaces') return Response.json([{ workspace_id: url.host === 'local.test' ? 'local-checkout' : 'remote-checkout', workspace_root: url.host === 'local.test' ? '/local/repo' : '/remote/repo', workspace_key: null, created_at: null, updated_at: null, last_accessed_at: null }]);
  if (/\/api\/workspaces\/[^/]+\/chats$/.test(url.pathname)) return failChatLookup ? Response.json({ detail: 'Chat lookup failed' }, { status: 400 }) : Response.json(ownedChats.get(`${owner}:${url.host}`) ?? []);
  if (/\/api\/workspaces\/[^/]+\/chats\/[^/]+$/.test(url.pathname)) return Response.json({ ...(ownedChats.get(`${owner}:${url.host}`)?.at(-1) ?? {}), messages: [] });
  if (url.pathname.endsWith('/harness/status')) return Response.json({ connected: false });
  if (url.pathname === '/llm/v1/models') return Response.json({ data: [{ id: 'test-model', name: 'Test model', object: 'model' }] });
  const mr = {
    id: 10, iid: 1, project_id: 5, title: `${owner}: ${url.host} fix`, description: `${owner}: ${url.host} description`,
    state: 'opened', source_branch: 'fix', target_branch: 'master', web_url: `${gitlabInstance}/team/repo/-/merge_requests/1`,
    http_url_to_repo: `${gitlabInstance}/team/repo.git`,
    author: { id: 1, username: owner }, references: { full: 'team/repo!1' }, labels: [],
    created_at: '2026-09-25T00:00:00Z', updated_at: '2026-09-25T00:00:00Z',
  };
  if (url.pathname.endsWith('/mr/list')) {
    const candidates = [mr, { ...mr, id: 20, iid: 2, project_id: 6, title: `${owner}: ${url.host} earlier change`, references: { full: 'aaa/earlier!2' }, updated_at: '2026-09-01T00:00:00Z' }];
    const items = candidates.filter(item => item.title.includes(url.searchParams.get('search') ?? ''));
    return Response.json({ count: items.length, truncated: false, items });
  }
  if (url.pathname.endsWith('/mr/5/1')) return Response.json(mr);
  if (url.pathname.endsWith('/changes')) return Response.json({ ...mr, changes: changedFiles.map(path => ({ old_path: path, new_path: path, diff: '@@ -1 +1 @@\n-old\n+new\n' })) });
  if (url.pathname.endsWith('/discussions')) return Response.json({ items: [{ id: 'thread-1', notes: [{ id: 1, body: `${owner}: ${url.host} feedback`, system: false, resolvable: true, resolved: false, author: { id: 2, username: 'reviewer' } }] }] });
  if (url.pathname.endsWith('/approvals')) return Response.json({ approved_by: approvalGranted ? [{ user: { id: 1, username: owner } }] : [], approvals_left: approvalGranted ? 0 : 1, approvals_required: 1 });
  if (url.pathname.endsWith('/pipeline-status')) return failPipeline ? Response.json({ detail: 'Pipeline unavailable' }, { status: 400 }) : Response.json({ pipelines: [], latest: { id: pipelineId, updated_at: String(pipelineRevision), status: 'failed', jobs: [...(extraPipelineFailure ? [{ id: 2, name: 'New build failure', stage: 'build', status: 'failed' }] : []), { id: 1, name: `${owner}: ${url.host} Unit tests`, stage: 'test', status: 'failed' }], jenkins_jobs: [], failed_jobs: [], failure_details: [] } });
  if (url.pathname.endsWith('/job-log')) return Response.json({ log: `${owner}: ${url.host} test failure log` });
  if (url.pathname.endsWith('/risk-hint')) return Response.json({ risky: false, signals: [] });
  throw new Error('Unexpected fixture read: ' + url.pathname);
};
function Shell() {
  const { selectSpace } = useSpaceNavigation();
  const { activeSpace, isReady } = useActiveSpace();
  return <div className="flex h-screen flex-col bg-background text-foreground">
    <AppChromeThemeBridge />
    <nav className="flex shrink-0 gap-4 p-3"><button onClick={() => void selectSpace('space_local')}>This Mac</button><button onClick={() => void selectSpace('space_remote')}>Build</button><output>{activeSpace.name}</output></nav>
    <main className="min-h-0 flex-1">{isReady && <Outlet />}</main>
  </div>;
}
const root = createRootRoute({ component: () => <SpaceNavigationProvider><Shell /></SpaceNavigationProvider> });
const app = createRoute({ getParentRoute: () => root, id: '_app' });
const mrRoute = createRoute({ getParentRoute: () => app, path: '/mr-hub/', validateSearch: (raw: Record<string, unknown>) => ({ project: raw.project ? Number(raw.project) : undefined, iid: raw.iid ? Number(raw.iid) : undefined }), component: MrHubPage });
function DraftFixture() {
  const { activeSpace } = useActiveSpace();
  const instance = useSyncExternalStore(listener => {
    gitlabInstanceListeners.add(listener); return () => { gitlabInstanceListeners.delete(listener); };
  }, () => gitlabInstances.get(`${account}:${activeSpace.runtimeUrl ? new URL(activeSpace.runtimeUrl).host : ''}`) ?? 'https://gitlab.test');
  const [file, setFile] = useState('a.ts');
  const [head, setHead] = useState('sha-1');
  Object.assign((window as any).mrTest, { setDraftFile: setFile, setDraftHead: setHead });
  return <MrInlineCommentComposer filePath={file} runtimeUrl={activeSpace.runtimeUrl}
    readOnly={!activeSpace.connected} mr={{ id: 10, project_id: 5, iid: 1, title: 'Review', description: '',
      state: 'opened', sha: head, web_url: `${instance}/team/repo/-/merge_requests/1`,
      source_branch: 'fix', target_branch: 'master', created_at: '', updated_at: '' }}
    onPosted={() => { (window as any).mrTest.inlinePosted += 1; }} />;
}
const draftRoute = createRoute({ getParentRoute: () => app, path: '/review-draft', component: DraftFixture });
function ChatFixture() {
  const visible = useSyncExternalStore(listener => { chatVisibilityListeners.add(listener); return () => { chatVisibilityListeners.delete(listener); }; }, () => chatVisible);
  const { mrChatSession } = useSpaceNavigation();
  const { spaces } = useActiveSpace();
  const path = useLocation({ select: location => location.pathname });
  const match = /^\/workspace\/([^/]+)\/chat\/([^/]+)$/.exec(path);
  const runtimeUrl = spaces.find(space => space.workspaceIds.includes(match?.[1] ?? ''))?.runtimeUrl ?? null;
  const props = match && { workspaceId: match[1], chatId: match[2], runtimeUrl, composerPreferences: { mode: 'edit', llm_id: 'test-model', extra_tool_server_ids: [] } };
  Object.assign((window as any).mrTest, {
    mrHandoffs: () => [...mrChatSession.getState().entries.values()].map(entry => ({ spaceId: entry.target.spaceId, title: entry.context.title })),
    setCheckoutPath: (path: string | null) => {
      const entry = [...mrChatSession.getState().entries.values()].find(entry => entry.target.workspaceId === match?.[1] && entry.target.chatId === match?.[2]);
      if (entry) mrChatSession.getState().enqueue(entry.target, entry.owner, { ...entry.context, checkoutPath: path }, entry.gitlabRevision);
    },
  });
  return <ConversationSurfaceVisibility visible={visible}><div data-mr-chat-probe><p>Other page</p>{props && <>
    <MrOpenInGitlab workspaceId={props.workspaceId} chatId={props.chatId} />
    <MrChatPendingActionRunner {...props} />
    <MrChatSummaryFollowups {...props} userMessageCount={1} />
  </>}</div></ConversationSurfaceVisibility>;
}
const fallback = createRoute({ getParentRoute: () => app, path: '$', component: ChatFixture });
const router = createRouter({ routeTree: root.addChildren([app.addChildren([mrRoute, draftRoute, fallback])]), history: createMemoryHistory({ initialEntries: ['/mr-hub'] }) });
createRoot(document.getElementById('root')!).render(<React.StrictMode><QueryClientProvider client={queryClient}><TooltipProvider><SpaceProvider><RouterProvider router={router} /></SpaceProvider></TooltipProvider></QueryClientProvider></React.StrictMode>);
