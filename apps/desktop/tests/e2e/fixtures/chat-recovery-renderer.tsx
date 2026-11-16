import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider, useRouterState } from '@tanstack/react-router';
import { createEmptyClientViewState } from 'zod-runtime-bindings/protocol';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { PostHogProvider } from 'posthog-js/react';
import chat from '../../../../../packages/localization/renderer/en/chat.json';
import common from '../../../../../packages/localization/renderer/en/common.json';
import sidebar from '../../../../../packages/localization/renderer/en/sidebar.json';
import workspace from '../../../../../packages/localization/renderer/en/workspace.json';
import errors from '../../../../../packages/localization/renderer/en/errors.json';
import settings from '../../../../../packages/localization/renderer/en/settings.json';
import notifications from '../../../../../packages/localization/renderer/en/notifications.json';
import profile from '../../../../../packages/localization/renderer/en/profile.json';
import type { SpaceSummary } from '../../../src/shared/space-types';
import { ConversationSurfaceVisibility } from '../../../src/renderer/src/chat-dock/conversation-visibility';
import { credentialCacheFixture } from './credential-cache';
import { defaultsManager } from '../../../src/renderer/src/features/settings/lib/defaults-store';
import '../../../src/renderer/src/globals.css';

void i18next.use(initReactI18next).init({ lng: 'en', initImmediate: false, interpolation: { escapeValue: false }, resources: { en: { chat, common, sidebar, workspace, errors, settings, notifications, profile } } });
const memoryMode = location.hash === '#memory';
const recoverySettingsMode = location.hash === '#recovery-settings';
const gitlabSettingsMode = location.hash === '#gitlab-settings';
const newChatMode = location.hash === '#new-chat';
const filesMode = location.hash === '#files';
const harnessComposerMode = location.hash.startsWith('#harness-composer');
const capabilitiesMode = location.hash === '#composer-capabilities' || harnessComposerMode;
const petChatMode = location.hash === '#pet-chat';
const petMode = petChatMode;
const shellMode = location.hash === '#health' || recoverySettingsMode || gitlabSettingsMode;
// The production feature-flag hook remains real; only its external SDK client
// is replaced, without initializing analytics or sending events.
const flags = { isFeatureEnabled: () => false, onFeatureFlags: () => () => {} };
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false }, mutations: { retry: false } } });
const requests: string[] = [];
const nativeMessages: unknown[] = [];
let holdActivation = false;
let failActivation = false;
let releaseActivation: (() => void) | null = null;
const issueActions: unknown[] = [];
let releaseNetwork: ((reachable: boolean) => void) | null = null;
let holdIssueAction = false;
let resolveIssueAction: ((result: { ok: boolean; error?: string }) => void) | null = null;
const unexpectedRequests: string[] = [];
const petLocalModels = ['local-default', 'local-specific'];
const hostListeners = new Set<(message: unknown) => void>();
const spaceListeners = new Set<(snapshot: unknown) => void>();
const desktopListeners = new Set<(state: unknown) => void>();
const issueListeners = new Set<(event: unknown) => void>();
let desktopState = { lifecyclePhase: 'authenticated', gatewayReachable: true, connectivity: null, updateRequired: null,
  sshAvailable: true, experimentalFeatures: { ssh_workspaces: true, acp_harnesses: !location.hash.includes('acp-off') } };
let issues: unknown[] = [];
const local: SpaceSummary = {
  id: 'space_local', name: 'This Mac', icon: 'monitor', kind: 'local', color: '#66c2e9', isActive: true,
  status: 'connected', connected: true, runtimeUrl: 'http://local.test', runtimeTransportToken: null,
  generation: 0, hostId: null, workspaceIds: ['local-project'], lastActiveWorkspaceId: 'local-project',
  error: null, failure: null, connection: null,
};
let remote: SpaceSummary = { ...local, id: 'space_remote', name: 'Build', icon: 'server', kind: 'ssh',
  isActive: false, runtimeUrl: 'http://remote.test', runtimeTransportToken: 'fixture-remote-token', generation: 1, hostId: 'build',
  workspaceIds: ['remote-project'], lastActiveWorkspaceId: 'remote-project', connection: { host: 'build.test', user: 'dev', port: 22 } };
let hostState = { ...createEmptyClientViewState(), runtimeUrl: 'http://local.test', runtimeStatus: 'ready',
  user: { id: 'alice', email: 'alice@example.test' }, activeWorkspaceId: 'remote-project', workspacePath: '/remote',
  workspaceRuntimeUrls: { 'local-project': 'http://local.test', 'remote-project': 'http://remote.test' } };
const failures = new Set(['remote-chat']);
const heldReads = new Map<string, Promise<string>>();
const releaseReads = new Map<string, (title: string) => void>();
const activityChats = new Map<string, unknown[]>();
let newChatCommits = 0;
let failFileListing = false;
let listedFile = 'retained.ts';
const fileListingRequests: unknown[] = [];
let activeSpaceId = shellMode || petMode ? 'space_remote' : 'space_local';
let holdInitialSpaces = false;
let failSpacesRead = false;
let spacesReadCount = 0;
const initialSpaceReads: Array<() => void> = [];
const activatedProjects: Array<string | null> = [];
const activatedSpaces: string[] = [];
const createdChats: unknown[] = [];
const chatCreations: Array<(failed?: boolean) => void> = [];
const sentPrompts: unknown[] = [];
// The Pet chat's stored-preference writes, its sends and its hides, in order.
// A held write stays in flight until released.
const petEvents: string[] = [];
let releasePetPatch: (() => void) | null = null;
let holdPetPatch = new URLSearchParams(location.search).has('holdPetPatch');
// A quick-chat prompt the Pet hands its new chat, sent as the composer mounts.
const petInitialPrompt = new URLSearchParams(location.search).get('initial');
let holdPrompt = false;
const promptReplies: Array<(accepted: boolean) => void> = [];
let holdTemplates = false;
let starterPackAvailable = true;
const templateReads: Array<() => void> = [];
const starterPacks: unknown[] = [];
const starterCreations: Array<() => void> = [];
const noProjectCreations: Array<(failed: boolean) => void> = [];
let localProjects = [{ id: 'local-project', label: 'Local', workspace_root: '/local', kind: 'local' }];
const recoveryCalls: Array<{ url: string; account: string | undefined; body: unknown }> = [];
const gatewayCompression = new Map<string, boolean>();
const gatewaySettingsWrites: Array<{ url: string; body: unknown }> = [];
const recoveryHolds = new Set<string>();
const recoveryFailures = new Set<string>();
const recoveryReplies: Array<{ kind: string; resolve: () => void }> = [];
const recovered = new Set<string>();
const gitlabWrites: Array<{ url: string; account: string | undefined; body: unknown }> = [];
const gitlabStatuses = new Map<string, { connected: boolean; username: string; gitlab_url: string }>();
let holdGitlabRead = false;
let failGitlabRead = false;
let holdGitlabWrite = false;
let failGitlabWrite = false;
const gitlabReads: Array<() => void> = [];
const gitlabReplies: Array<() => void> = [];
const integrationDeletes: Array<{ url: string; account: string | undefined }> = [];
let holdIntegrationDelete = false;
const integrationDeleteReplies: Array<(fail: boolean) => void> = [];
let heldWorkspaceKind: 'local' | 'remote' | null = null;
const workspaceReplies: Array<() => void> = [];
async function readRecoveryWorkspaces<T>(kind: 'local' | 'remote', rows: T): Promise<T> {
  if (recoverySettingsMode && heldWorkspaceKind === kind) {
    heldWorkspaceKind = null;
    await new Promise<void>(resolve => workspaceReplies.push(resolve));
  }
  return rows;
}
const snapshot = () => ({ activeSpaceId, spaces: [local, remote].map(space => ({ ...space, isActive: space.id === activeSpaceId })) });
const emitHost = () => hostListeners.forEach(listener => listener({ type: 'initState', state: hostState }));
const emitDesktop = () => desktopListeners.forEach(listener => listener(desktopState));
Object.assign(window, { chatRecovery: { requests, nativeMessages, issueActions, unexpectedRequests, joins: [], marker: 'retained shell',
  ...credentialCacheFixture(client, () => ({ accountId: hostState.user!.id, spaceId: activeSpaceId,
    generation: (activeSpaceId === local.id ? local : remote).generation })),
  createdChats, sentPrompts, petEvents, starterPacks,
  releasePetPatch: () => { holdPetPatch = false; releasePetPatch?.(); },
  recoveryCalls,
  gatewaySettingsWrites,
  integrationDeletes,
  holdIntegrationDelete: () => { holdIntegrationDelete = true; },
  integrationDeletesPending: () => integrationDeleteReplies.length,
  releaseIntegrationDeletes: (fail = false) => { holdIntegrationDelete = false; integrationDeleteReplies.splice(0).forEach(resolve => resolve(fail)); },
  removeRemoteProject: () => { remote = { ...remote, workspaceIds: [] }; spaceListeners.forEach(listener => listener(snapshot())); },
  restoreRemoteProject: () => { remote = { ...remote, workspaceIds: ['remote-project'] }; spaceListeners.forEach(listener => listener(snapshot())); },
  gitlabWrites,
  holdGitlabRead: () => { holdGitlabRead = true; },
  failGitlabRead: (fail: boolean) => { failGitlabRead = fail; },
  gitlabReadsPending: () => gitlabReads.length,
  releaseGitlabReads: () => { holdGitlabRead = false; gitlabReads.splice(0).forEach(resolve => resolve()); },
  holdGitlabWrite: () => { holdGitlabWrite = true; },
  gitlabWritesPending: () => gitlabReplies.length,
  releaseGitlabWrites: () => { holdGitlabWrite = false; gitlabReplies.splice(0).forEach(resolve => resolve()); },
  failGitlabWrite: (fail: boolean) => { failGitlabWrite = fail; },
  invalidateGitlab: () => client.invalidateQueries({ queryKey: ['mr-hub', 'gitlab-status'] }),
  hasQuery: (name: string) => client.getQueryCache().getAll().some(query => query.queryKey[0] === name),
  cachedData: () => ({ queries: client.getQueryCache().getAll().map(query => query.state.data), mutations: client.getMutationCache().getAll().map(mutation => mutation.state.variables) }),
  failRecovery: (kind: string, fail: boolean) => { if (fail) recoveryFailures.add(kind); else recoveryFailures.delete(kind); },
  holdRecovery: (kind: string) => recoveryHolds.add(kind),
  recoveryPending: (kind: string) => recoveryReplies.filter(reply => reply.kind === kind).length,
  releaseRecovery: (kind: string) => {
    recoveryHolds.delete(kind);
    const replies = recoveryReplies.filter(reply => reply.kind === kind);
    replies.forEach(reply => { recoveryReplies.splice(recoveryReplies.indexOf(reply), 1); reply.resolve(); });
  },
  holdWorkspaceRead: (kind: 'local' | 'remote') => { heldWorkspaceKind = kind; },
  workspaceReadsPending: () => workspaceReplies.length,
  releaseWorkspaceReads: () => workspaceReplies.splice(0).forEach(resolve => resolve()),
  holdTemplates: () => { holdTemplates = true; },
  starterPackAvailable: (available: boolean) => { starterPackAvailable = available; },
  invalidateTemplates: () => client.invalidateQueries({ queryKey: ['workspace-templates'] }),
  templatesPending: () => templateReads.length,
  releaseTemplates: () => { holdTemplates = false; templateReads.splice(0).forEach(resolve => resolve()); },
  restartLocalGeneration: () => { local.generation += 1; spaceListeners.forEach(listener => listener(snapshot())); },
  holdPrompt: () => { holdPrompt = true; },
  promptPending: () => promptReplies.length,
  promptAcceptance: () => holdPrompt
    ? new Promise<boolean>(resolve => { holdPrompt = false; promptReplies.push(resolve); })
    : Promise.resolve(true),
  replyToPrompt: (accepted: boolean) => promptReplies.shift()?.(accepted),
  releaseChat: (failed = false) => chatCreations.shift()?.(failed),
  globalDefaultModel: () => defaultsManager.get().llmId,
  setGlobalDefaultModel: (llmId: string | null) => defaultsManager.patch({ llmId }),
  twoLocalProjects: () => {
    localProjects = [{ id: 'local-project', label: 'Local', workspace_root: '/local', kind: 'local' },
      { id: 'local-second', label: 'Second', workspace_root: '/second', kind: 'local' }];
    local.workspaceIds = localProjects.map(project => project.id);
    spaceListeners.forEach(listener => listener(snapshot()));
    return client.invalidateQueries({ queryKey: ['workspaces'] });
  },
  refreshLocalProjects: () => {
    localProjects = localProjects.map(project => ({ ...project, updated_at: new Date().toISOString() }));
    return client.invalidateQueries({ queryKey: ['workspaces'] });
  },
  releaseStarter: () => starterCreations.shift()?.(),
  noProjectPending: () => noProjectCreations.length,
  releaseNoProject: (failed: boolean) => noProjectCreations.shift()?.(failed),
  emptyLocalSpace: () => {
    localProjects = [];
    local.workspaceIds = [];
    local.lastActiveWorkspaceId = null;
    spaceListeners.forEach(listener => listener(snapshot()));
    void client.invalidateQueries({ queryKey: ['workspaces'] });
  },
  newChatCommits: () => newChatCommits,
  pendingQueries: () => client.isFetching(),
  fileListingRequests,
  fileListing: (fail: boolean, name = 'retained.ts') => { failFileListing = fail; listedFile = name; },
  refreshFiles: () => client.invalidateQueries({ queryKey: ['fs-children'] }),
  activityChats: (workspaceId: string, chatIds: string[]) => {
    const origin = workspaceId === 'local-project' ? 'http://local.test' : remote.runtimeUrl;
    activityChats.set(JSON.stringify([hostState.user?.id, origin, workspaceId]), chatIds.map(chat_id => ({
      chat_id, workspace_id: workspaceId, title: `Activity ${chat_id}`, status: 'open', is_pinned: false,
      metadata: {}, extra: {}, created_at: '2026-09-01T10:00:00Z', updated_at: '2026-09-01T10:00:00Z',
    })));
    return client.invalidateQueries({ queryKey: ['workspaceChats'] });
  },
  initialSpacesPending: () => initialSpaceReads.length,
  spacesReadCount: () => spacesReadCount,
  failSpacesRead: (fail: boolean) => { failSpacesRead = fail; },
  holdSpacesRead: () => { holdInitialSpaces = true; },
  invalidateSpaces: () => client.invalidateQueries({ queryKey: ['spaces'] }),
  activatedProjects,
  activatedSpaces,
  releaseInitialSpaces: () => { holdInitialSpaces = false; initialSpaceReads.splice(0).forEach(resolve => resolve()); },
  invalidateQueries: () => client.invalidateQueries(),
  activeSpace: () => activeSpaceId,
  spaceSnapshot: () => client.getQueryData(['spaces']),
  holdActivation: () => { holdActivation = true; },
  failActivation: (value: boolean) => { failActivation = value; },
  activationPending: () => Boolean(releaseActivation),
  releaseActivation: () => { releaseActivation?.(); releaseActivation = null; },
  nativeNavigate: (to: string) => hostListeners.forEach(listener => listener({ type: 'navigate', to, reason: 'native_notification' })),
  releaseNetwork: (reachable: boolean) => { releaseNetwork?.(reachable); releaseNetwork = null; },
  networkPending: () => Boolean(releaseNetwork),
  focusProject: (workspaceId: string | null) => { hostState = { ...hostState, activeWorkspaceId: workspaceId as any }; emitHost(); },
  holdIssueAction: () => { holdIssueAction = true; },
  releaseIssueAction: () => { resolveIssueAction?.({ ok: false, error: 'Old local repair failed' }); resolveIssueAction = null; },
  fail: (value: boolean, id = 'remote-chat') => { if (value) failures.add(id); else failures.delete(id); },
  hold: (id: string, url = remote.runtimeUrl, workspaceId = 'remote-project') => {
    const key = `${url}/api/workspaces/${workspaceId}/chats/${id}`;
    heldReads.set(key, new Promise(resolve => { releaseReads.set(key, resolve); }));
  },
  release: (id: string, title: string, url = remote.runtimeUrl, workspaceId = 'remote-project') => {
    const key = `${url}/api/workspaces/${workspaceId}/chats/${id}`;
    releaseReads.get(key)?.(title); releaseReads.delete(key);
  },
  selectSpace: (id: string) => { activeSpaceId = id; spaceListeners.forEach(listener => listener(snapshot())); },
  desktop: (patch: Partial<typeof desktopState>) => { desktopState = { ...desktopState, ...patch }; emitDesktop(); },
  issue: (issue: unknown) => { issues = [issue]; issueListeners.forEach(listener => listener({ type: 'added', issue })); },
  clearIssues: () => { issues = []; issueListeners.forEach(listener => listener({ type: 'cleared' })); },
} });
Object.assign(window, { electronAPI: {
  updateTrayUnreadChats: async () => {},
  publishDesktopPetActivity: async () => {},
  onGhostModeSnapshot: () => () => {},
  getGhostModeSnapshot: async () => ({ status: 'ready', invocation: {
    invocationId: 'pet-invocation', userId: 'alice', workspaceId: 'local-project', chatId: 'pet-chat',
    runtimeUrl: 'http://local.test', createdAt: new Date().toISOString(),
    ...(petInitialPrompt ? { initialSubmission: { id: 'pet-initial', text: petInitialPrompt } } : {}),
  } }),
  hideGhostMode: async () => { petEvents.push('hide'); },
  claimGhostSubmission: async (id: string) => id === 'pet-initial',
  getProfile: async () => { throw new Error('Fixture profile statistics unavailable'); },
  notifyNotification: () => {},
  platform: 'darwin',
  onHostMessage: (listener: (message: unknown) => void) => { hostListeners.add(listener); return () => hostListeners.delete(listener); },
  onDesktopState: (listener: (state: unknown) => void) => { desktopListeners.add(listener); return () => desktopListeners.delete(listener); },
  onSshBootstrapProgress: () => () => {},
  onSshHostStateChanged: () => () => {},
  sendMessage: (message: { type: string }) => { nativeMessages.push(message); if (message.type === 'ready') queueMicrotask(() => { emitHost(); emitDesktop(); }); },
  listSpaces: async () => {
    spacesReadCount += 1;
    const result = snapshot();
    if (holdInitialSpaces) await new Promise<void>(resolve => initialSpaceReads.push(resolve));
    if (failSpacesRead) throw new Error('Fixture could not load Spaces');
    return result;
  },
  activateSpace: async (id: string) => {
    activatedSpaces.push(id);
    activeSpaceId = id; spaceListeners.forEach(listener => listener(snapshot()));
    if (holdActivation) {
      holdActivation = false;
      await new Promise<void>(resolve => { releaseActivation = resolve; });
    }
    if (failActivation) throw new Error('Fixture SSH connection failed');
    return { activated: activeSpaceId === id, snapshot: snapshot(), endpoint: null };
  },
  onSpacesChanged: (listener: (snapshot: unknown) => void) => { spaceListeners.add(listener); return () => spaceListeners.delete(listener); },
  listLocalWorkspaces: async () => readRecoveryWorkspaces('local', localProjects),
  ensureNoProjectWorkspace: () => new Promise<{ workspaceId: string }>((resolve, reject) => {
    noProjectCreations.push(failed => failed
      ? reject(new Error('Old local no-project creation failed'))
      : resolve({ workspaceId: 'no-project' }));
  }),
  ensureDefaultWorkspace: async (request: unknown) => {
    starterPacks.push(request);
    const workspaceId = 'starter-' + starterPacks.length;
    await new Promise<void>(resolve => starterCreations.push(resolve));
    localProjects.push({ id: workspaceId, label: 'General', workspace_root: '/starter', kind: 'local' });
    local.workspaceIds = localProjects.map(project => project.id);
    // Main publishes registration, but does not choose an active project.
    spaceListeners.forEach(listener => listener(snapshot()));
    // IPC publication and reply are separate messages. Let the renderer see
    // registration before delivering the completion, as real main can do.
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return { workspaceId };
  },
  listRemoteWorkspaces: async () => recoverySettingsMode ? readRecoveryWorkspaces('remote', ['remote-project', 'other-machine-project'].map(id => ({
    id, label: id, kind: 'ssh', workspaceRoot: '/desktop-navigation-only/' + id, workspaceKey: id + '-key',
    remoteRoot: id === 'remote-project' ? '/remote' : '/other-machine', host: id === 'remote-project' ? 'build.test' : 'other.test',
    user: 'dev', port: 22, createdAt: '2026-09-01', updatedAt: '2026-09-01', connected: remote.connected, runtimeUrl: remote.runtimeUrl,
  }))) : newChatMode ? [{ id: 'remote-project', label: 'Remote', remoteRoot: '/remote', kind: 'ssh', connected: remote.connected }] : [],
  listRemoteHosts: async () => [],
  getWorkspaceSession: async (workspaceId: string) => {
    if (workspaceId !== 'remote-project') throw new Error(`Unexpected workspace session: ${workspaceId}`);
    return { workspaceId, kind: 'ssh', hostId: remote.hostId, runtimeUrl: remote.runtimeUrl,
      runtimeTransportToken: remote.runtimeTransportToken, generation: remote.generation,
      workspaceIds: remote.workspaceIds, connected: remote.connected };
  },
  gitStatus: async (workspaceId: string) => {
    if (workspaceId !== 'remote-project') throw new Error(`Unexpected Git owner: ${workspaceId}`);
    return { is_repo: false, branch: '', files: [] };
  },
  fsListChildren: async (input: { scope: { kind: string; workspaceId: string }; path: string }) => {
    if (!filesMode || input.scope.kind !== 'workspace' || input.scope.workspaceId !== 'remote-project') throw new Error('Unexpected filesystem owner');
    fileListingRequests.push(input);
    if (failFileListing) throw new Error('Fixture file listing unavailable');
    return { scope: input.scope, root: '/remote', path: input.path, parent: null, truncated: false,
      entries: [{ name: listedFile, path: listedFile, kind: 'file', sizeBytes: 10, hidden: false }] };
  },
  ptyList: async (workspaceId: string) => {
    if (workspaceId !== 'remote-project') throw new Error(`Unexpected shell owner: ${workspaceId}`);
    return [];
  },
  onPtyStatus: () => () => {},
  refreshWorkspaceGitStates: async () => ({}),
  onRepositoryStateChanged: () => () => {},
  listIssues: async () => [],
  reportIssue: async () => null,
  detectEditors: async () => ({ vscode: false, cursor: false, zed: false, sublime: false }),
  activateWorkspace: async (id: string | null) => { activatedProjects.push(id); return null; },
  getOnboardingSession: async () => ({ completedAt: null }),
  updaterCheckNow: async () => null,
  listAppIssues: async () => issues,
  onAppIssue: (listener: (event: unknown) => void) => { issueListeners.add(listener); return () => issueListeners.delete(listener); },
  getPendingAppLifecycleNotification: async () => null,
  retryNetworkCheck: () => new Promise<boolean>(resolve => { releaseNetwork = resolve; }),
  runIssueAction: async (action: unknown) => {
    issueActions.push(action);
    if (!holdIssueAction) return { ok: true };
    holdIssueAction = false;
    return new Promise(resolve => { resolveIssueAction = resolve; });
  },
  dismissAppIssue: async (id: string) => { issueListeners.forEach(listener => listener({ type: 'dismissed', id })); },
} });
window.fetch = async (input, init) => {
  const request = new Request(input, init);
  requests.push(request.url);
  const path = new URL(request.url).pathname;
  const match = path.match(/^\/api\/workspaces\/([^/]+)\/chats\/([^/]+)$/);
  const memoryMatch = path.match(/^\/api\/workspaces\/([^/]+)\/memory(?:\/(.+))?$/);
  let body: unknown;
  if (path === '/api/execution-harnesses/qoder/options' && location.hash.includes('harness-down')) {
    return new Response(JSON.stringify({ detail: 'Qoder is not signed in' }), { status: 502, headers: { 'Content-Type': 'application/json' } });
  }
  if (path === '/api/execution-harnesses/qoder/commands') {
    return new Response(JSON.stringify([
      { name: 'review', description: 'Review the changes', hint: '[target]' },
      { name: 'quest', description: 'Plan, then build' },
    ]), { headers: { 'Content-Type': 'application/json' } });
  }
  if (path === '/api/execution-harnesses/qoder/options') {
    // Like Qoder: effort is offered once a reasoning model is picked.
    const picks = JSON.parse(new URL(request.url).searchParams.get('picks') ?? '{}') as Record<string, string>;
    const effort = picks.model === 'deep' ? [{
      id: 'reasoning_effort', name: 'Effort', category: 'thought_level', type: 'select', current_value: 'high',
      choices: [{ value: 'low', name: 'Low', group: null }, { value: 'high', name: 'High', group: null }],
    }] : [];
    body = [...effort, {
      id: 'mode', name: 'Mode', category: 'mode', type: 'select', current_value: 'default',
      choices: [
        { value: 'default', name: 'Default', description: 'Prompts for approval', group: null },
        { value: 'yolo', name: 'Bypass Permissions', description: 'Auto-approves all tools', group: null },
        { value: 'plan', name: 'Plan', description: 'Plans before editing', group: null },
      ],
    }, {
      id: 'model', name: 'Model', category: 'model', type: 'select', current_value: 'auto',
      choices: [
        { value: 'auto', name: 'Auto', description: 'Picks per task', group: null },
        { value: 'deep', name: 'Deep', description: 'Reasoning', group: 'Frontier' },
      ],
    }, {
      // Like Claude Agent's extras: an On/Off select and a persona.
      id: 'fast', name: 'Fast mode', category: 'model_config', type: 'select', current_value: 'off',
      description: 'Faster responses', choices: [{ value: 'on', name: 'On', group: null }, { value: 'off', name: 'Off', group: null }],
    }, {
      id: 'agent', name: 'Agent', category: null, type: 'select', current_value: 'default',
      choices: [{ value: 'default', name: 'Default', group: null }, { value: 'reviewer', name: 'reviewer', group: null }],
    }];
  } else if (path === '/api/execution-harnesses') {
    body = [
      { id: 'zod', label: 'Zod', kind: 'native', available: true, reason: null },
      { id: 'qoder', label: 'Qoder', kind: 'acp', available: !location.hash.includes('unavailable'), reason: location.hash.includes('unavailable') ? 'Not installed on this Space' : null, icon: 'https://cdn.agentclientprotocol.com/registry/v1/latest/qoder.svg' },
    ];
  } else if (gitlabSettingsMode && request.method === 'DELETE' && /^\/api\/mr-hub\/(gitlab|harness)\/token$/.test(path)) {
    const account = hostState.user?.id;
    const origin = new URL(request.url).origin;
    const key = JSON.stringify([account, origin]);
    integrationDeletes.push({ url: request.url, account });
    if (holdIntegrationDelete && await new Promise<boolean>(resolve => integrationDeleteReplies.push(resolve))) throw new Error('Disconnect unavailable');
    if (path.includes('/gitlab/')) gitlabStatuses.set(key, { connected: false, username: '', gitlab_url: gitlabStatuses.get(key)?.gitlab_url ?? 'https://' + new URL(origin).hostname + '-' + account + '.example.test' });
    body = { connected: false };
  } else if (gitlabSettingsMode && path.startsWith('/api/mr-hub/gitlab/')) {
    const account = hostState.user?.id;
    const origin = new URL(request.url).origin;
    const key = JSON.stringify([account, origin]);
    const status = gitlabStatuses.get(key) ?? { connected: true, username: account ?? '', gitlab_url: 'https://' + new URL(origin).hostname + '-' + account + '.example.test' };
    if (request.method !== 'GET') {
      const input = await request.json();
      gitlabWrites.push({ url: request.url, account, body: input });
      if (holdGitlabWrite) await new Promise<void>(resolve => gitlabReplies.push(resolve));
      if (failGitlabWrite) throw new Error('GitLab validation unavailable');
      const saved = { ...status, gitlab_url: input.gitlab_url,
        ...(request.method === 'POST' ? { connected: true, username: account ?? '' } : {}) };
      gitlabStatuses.set(key, saved);
      body = saved;
    } else {
      if (holdGitlabRead) await new Promise<void>(resolve => gitlabReads.push(resolve));
      if (failGitlabRead) throw new Error('GitLab status unavailable');
      body = status;
    }
  } else if (recoverySettingsMode && path === '/api/gateway/settings') {
    const origin = new URL(request.url).origin;
    if (request.method === 'PUT') {
      const input = await request.json() as { request_compression: boolean };
      gatewaySettingsWrites.push({ url: request.url, body: input });
      gatewayCompression.set(origin, input.request_compression);
    }
    body = { request_compression: gatewayCompression.get(origin) ?? true };
  } else if (recoverySettingsMode && path.startsWith('/api/chat-recovery/')) {
    const kind = path.split('/').at(-1)!;
    const account = hostState.user?.id;
    const key = JSON.stringify([account, new URL(request.url).origin]);
    const count = account === 'bob' ? 7 : new URL(request.url).hostname === 'local.test' ? 2 : 5;
    recoveryCalls.push({ url: request.url, account, body: await request.json() });
    // Snapshot the reply before holding it to expose stale-result races.
    const status = {
      in_sync: recovered.has(key) || kind === 'run', filesystem_chat_count: count, filesystem_segment_count: count,
      database_chat_count: recovered.has(key) || kind === 'run' ? count : 0,
      database_segment_count: recovered.has(key) || kind === 'run' ? count : 0,
      missing_chat_count: recovered.has(key) || kind === 'run' ? 0 : count,
      missing_segment_count: recovered.has(key) || kind === 'run' ? 0 : count,
      database_only_chat_count: 0, database_only_segment_count: 0, conflicting_chat_count: 0, unregistered_workspace_chat_count: 0,
    };
    if (recoveryHolds.has(kind)) await new Promise<void>(resolve => recoveryReplies.push({ kind, resolve }));
    if (recoveryFailures.has(kind)) throw new Error('Fixture recovery ' + kind + ' unavailable');
    if (kind === 'run') recovered.add(key);
    body = kind === 'status' ? status : { status, backup_created: true, recovered_workspace_count: 1,
      recovered_chat_count: count, recovered_segment_count: count, skipped_chat_count: 0, skipped_chats: [] };
  } else if (memoryMatch) {
    if (memoryMatch[1] !== 'remote-project') throw new Error(`Unexpected Memory owner: ${memoryMatch[1]}`);
    const filePath = memoryMatch[2] ? decodeURIComponent(memoryMatch[2]) : null;
    body = filePath ? {
      path: filePath,
      markdown: `${hostState.user?.id}: ${new URL(request.url).host} ${filePath} content${filePath === 'MEMORY.md' ? '\n\n[Saved note](./note.md)' : ''}`,
      metadata: { kind: filePath === 'MEMORY.md' ? 'index' : 'entry', name: 'Saved note', slug: 'note', type: 'project' },
    } : { default_path: 'MEMORY.md', files: [
      { path: 'MEMORY.md', name: 'Index', kind: 'file' },
      { path: 'note.md', name: 'Saved note', kind: 'file', type: 'project' },
    ] };
  } else if (match?.[2] === 'pinned') {
    body = [];
  } else if (petChatMode && request.method === 'PATCH' && match?.[2] === 'pet-chat') {
    const { composer_preferences: preferences } = await request.json();
    petEvents.push(`patch:${preferences?.llm_id}`);
    if (holdPetPatch) await new Promise<void>((resolve) => { releasePetPatch = resolve; });
    petEvents.push('patched');
    body = { chat_id: match[2], workspace_id: match[1], title: 'Loaded pet-chat', status: 'open',
      is_pinned: false, metadata: {}, extra: {}, messages: [], composer_preferences: preferences };
  } else if (match) {
    // Held by chat, whatever window of turns the read asks for.
    const readKey = request.url.split('?')[0];
    const held = heldReads.get(readKey);
    heldReads.delete(readKey);
    const title = held ? await held : `Loaded ${match[2]}`;
    if (failures.has(match[2])) throw new Error('Chat record temporarily unavailable');
    body = { chat_id: match[2], workspace_id: match[1], title, status: 'open',
      is_pinned: false, metadata: {}, extra: {}, messages: [], composer_preferences: {
        mode: 'agent', llm_id: null, thinking_level: null, extra_tool_server_ids: [], disabled_mcp_server_ids: [],
      } };
  } else if (memoryMode && path === '/api/workspaces/remote-project/chats/memory-chat/todos') {
    body = [];
  }
  else if (newChatMode && path === '/api/llm/providers') body = [];
  else if (newChatMode && path === '/api/preferences/auto-mode') body = { question_timeout_seconds: 300 };
  else if (newChatMode && path === '/api/model-recovery/settings') body = { automatic_model_fallback: true, fallback_models: ['fixture-model', 'fixture-model'] };
  else if (petMode && path === '/llm/v1/models') {
    body = { data: (new URL(request.url).hostname === 'local.test' ? petLocalModels : ['remote-only'])
      .map(id => ({ id, name: id })) };
  }
  else if (petMode && path === '/api/llm/refresh-catalog-assets') body = { provider_presets: false, prices: false };
  else if (petMode && path === '/ready') body = { ready: true };
  else if (petMode && path === '/health') body = { ok: true, gateway_reachable: true };
  else if (petMode && path === '/api/llm/providers') body = [{ enabled: true, models:
    (new URL(request.url).hostname === 'local.test' ? ['local-default', 'local-specific'] : ['remote-only']).map(llm_id => ({ llm_id })) }];
  else if (path === '/llm/v1/models') body = { data: newChatMode ? [
    { id: 'fixture-model', name: 'Fixture model' },
    ...(newChatMode && new URL(request.url).hostname === 'local.test' ? [{ id: 'local-specific', name: 'Local specific model' }] : []),
  ] : [] };
  else if (path === '/api/store/composer/resolve') body = {
    composer_preferences: await request.json(), selected_service: 'agent', overrides_enabled: false,
    selected_agent: null, default_llm_id: null, default_llm: null, selected_llm_id: null, selected_llm: null,
    bound_mcp_servers: [], extra_tool_servers: [], enabled_mcp_servers: [], effective_model_name: null, request_params: {},
  };
  else if (['/api/store/mcp-servers', '/api/skills', '/api/prompts'].includes(path)) body = [];
  else if (path === '/api/mcp/config/global') body = { mcp_servers: {}, runtime_mcp_servers: [] };
  else if ((newChatMode || capabilitiesMode || petMode) && path === '/api/mcp/config') body = { mcp_servers: {}, runtime_mcp_servers: [] };
  else if (path === '/api/llm/refresh-catalog-assets') body = { provider_presets: false, prices: false };
  else if (/^\/api\/workspaces\/[^/]+\/scratchpad\/providers$/.test(path)) body = { providers: [] };
  else if ((newChatMode || petMode || !location.hash) && path === '/api/mr-hub/gitlab/status') body = { connected: false };
  // Chat's MR discovery now asks the owning Runtime directly. These setup
  // projects are not Git repositories; the dedicated MR fixture covers Git flows.
  else if ((newChatMode || petMode || !location.hash) && request.method === 'GET' && /^\/api\/workspaces\/[^/]+\/git\/identity$/.test(path)) body = null;
  else if (newChatMode && path === '/api/workspace-templates/exploration') {
    if (holdTemplates) await new Promise<void>(resolve => templateReads.push(resolve));
    body = { items: starterPackAvailable ? [{ category: 'general', display_name: 'Starter fixture', description: 'Starter fixture', version: '1', cached: true }] : [], stale: false };
  }
  else if (/^\/api\/workspaces\/[^/]+\/chats$/.test(path)) {
    if (newChatMode && request.method === 'POST') {
      const input = await request.json();
      const chatId = 'created-' + (createdChats.length + 1);
      createdChats.push({ url: request.url, accountId: hostState.user?.id, chatId, input });
      await new Promise<void>((resolve, reject) => chatCreations.push(failed => failed
        ? reject(new Error('Fixture chat allocation failed')) : resolve()));
      body = { chat_id: chatId, workspace_id: path.split('/')[3], title: input.title, status: 'open', is_pinned: false,
        metadata: {}, extra: {}, messages: [], composer_preferences: input.composer_preferences };
    } else body = activityChats.get(JSON.stringify([hostState.user?.id, new URL(request.url).origin, path.split('/')[3]])) ?? [];
  }
  else {
    unexpectedRequests.push(request.url);
    throw new Error(`Unexpected fixture request: ${request.method} ${request.url}`);
  }
  return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
};

async function boot() {
  const { WorkspaceFilesPanel } = await import('../../../src/renderer/src/features/files/components/WorkspaceFilesPanel');
  const [{ ChatShell }, { SpaceProvider }, { ChatProvider }, { TooltipProvider }, { desktopStreamRegistry }, { useChatStreamStore, chatStreamKey, getChatStreamSnapshot, getStreamingContentSnapshot }, { SidebarProvider }, { useUser }] = await Promise.all([
    import('../../../src/renderer/src/features/chat/components/chat-shell/chat-shell'),
    import('../../../src/renderer/src/providers/space-provider'),
    import('../../../src/renderer/src/providers/chat-provider'),
    import('../../../src/renderer/src/ui/tooltip'),
    import('./chat-recovery-transport'),
    import('../../../src/renderer/src/features/chat/state/chat-stream-store'),
    import('../../../src/renderer/src/ui/sidebar'),
    import('../../../src/renderer/src/providers/host-state-provider'),
  ]);
  const [{ default: AppLayout }, { SpaceNavigationProvider }, { AppNotificationCenter }, { IssueStoreProvider }] = await Promise.all([
    import('../../../src/renderer/src/routes/_app/-layout'),
    import('../../../src/renderer/src/features/spaces/SpaceNavigationProvider'),
    import('../../../src/renderer/src/features/notifications/AppNotificationCenter'),
    import('../../../src/renderer/src/features/issues/issue-store'),
  ]);
  const { toast } = await import('sonner');
  const { useRendererPreferencesStore } = await import('../../../src/renderer/src/state/preferences-store');
  Object.assign((window as any).chatRecovery, { toasts: () => toast.getHistory() });
  const { SettingsPage } = await import('../../../src/renderer/src/features/settings/components/SettingsPage');
  const { NewChatPage } = await import('../../../src/renderer/src/features/chat/components/NewChatPage');
  const { PetChatPanel } = await import('../../../src/renderer/src/features/desktop-pet/PetChatPanel');
  const { ChatInputComposer } = await import('../../../src/renderer/src/features/chat/components/chat-input-composer');
  const { useChatUiStore } = await import('../../../src/renderer/src/chat-dock/chat-ui-store');
  const { NEW_CHAT_DRAFT_CHAT_ID } = await import('../../../src/renderer/src/features/chat/lib/new-chat-draft');
  const { ConversationMiniDock } = await import('../../../src/renderer/src/chat-dock/ConversationMiniDock');
  const { setPaneState, patchChatSidePanelState } = await import('../../../src/renderer/src/chat-dock/conversation-pane-state-store');
  const { getMiniDockApi, getMiniDockHost, showPaneTool } = await import('../../../src/renderer/src/chat-dock/dock-actions');
  if (memoryMode) {
    setPaneState('memory-pane', { workspaceId: 'remote-project', chatId: 'memory-chat' });
    patchChatSidePanelState('remote-project', 'memory-chat', {
      activeTool: 'memory', secondarySidebarView: 'memory', toolsCollapsed: false,
    });
    Object.assign((window as any).chatRecovery, {
      memoryDock: () => getMiniDockApi('memory-pane'),
      memoryHost: () => getMiniDockHost('memory-pane'),
      showTool: (tool: 'memory' | 'todo') => showPaneTool('memory-pane', tool),
      invalidateMemory: () => client.invalidateQueries({ predicate: query => query.queryKey.some(key => typeof key === 'string' && key.includes('memory')) }),
    });
  }
  Object.assign((window as any).chatRecovery, {
    draft: (workspaceId: string, chatId = NEW_CHAT_DRAFT_CHAT_ID) => useChatUiStore.getState().getComposerDraft(workspaceId, chatId),
    setDraft: (workspaceId: string, value: string, chatId = NEW_CHAT_DRAFT_CHAT_ID) => useChatUiStore.getState().setComposerDraft(workspaceId, chatId, value),
  });
  function NewChatSurface() {
    // The real chat/new route passes its project to NewChatPage. Preserve that
    // boundary when the fixture switches a deep link into another Space.
    const pathname = useRouterState({ select: state => state.location.pathname });
    const workspaceId = /^\/workspace\/([^/]+)\/chat\/new$/.exec(pathname)?.[1];
    if (pathname === '/settings') return <SettingsPage initialSection="llms" />;
    return <React.Profiler id="new-chat" onRender={() => { newChatCommits += 1; }}><NewChatPage workspaceId={workspaceId} /></React.Profiler>;
  }
  function CapabilityComposer() {
    const [verified, setVerified] = useState(false);
    const [changes] = useState<unknown[]>([]);
    const [submissions] = useState<unknown[]>([]);
    const [chat, setChat] = useState(() => ({ chat_id: 'capability-chat', workspace_id: 'remote-project', workspace_root: '/remote',
      title: 'Capability fixture', status: 'open', is_pinned: false, metadata: {}, extra: {}, messages: [],
      composer_preferences: { mode: 'edit', llm_id: (harnessComposerMode ? null : 'saved-model') as string | null, thinking_level: 'high', extra_tool_server_ids: [], disabled_mcp_server_ids: [] } }));
    const [models] = useState(() => [{ llm_id: 'cached-model', display_name: 'Cached model', model_name: 'cached-model',
      supports_reasoning: true, reasoning_levels: ['low'], default_reasoning_effort: 'low' }]);
    Object.assign((window as any).chatRecovery, { preferenceChanges: changes, verifyModels: setVerified, submissions,
      clearModel: () => setChat(current => ({ ...current, composer_preferences: { ...current.composer_preferences, llm_id: null } })),
    });
    return <ChatInputComposer chat={chat as any} llms={models} canUseLlms={verified} canRefreshLlms={false}
      isBusy={false} isRefreshingLlms={false} onRefreshLlms={() => {}}
      onSubmit={async (text, preferences) => { submissions.push({ text, preferences }); return false; }} onStop={() => {}} runtimeUrlOverride="http://remote.test"
      onPreferencesChange={next => {
        changes.push(next);
        if (harnessComposerMode) setChat(current => ({ ...current, composer_preferences: next as typeof current.composer_preferences }));
      }} />;
  }
  desktopStreamRegistry.setLocalRuntimeUrl('http://local.test');
  desktopStreamRegistry.updateHostEndpoint({ hostId: 'build', runtimeUrl: remote.runtimeUrl, runtimeTransportToken: remote.runtimeTransportToken, generation: 1, workspaceIds: remote.workspaceIds });
  const replaceEndpoint = (url: string | null) => {
    remote = { ...remote, connected: Boolean(url), status: url ? 'connected' : 'unreachable', runtimeUrl: url,
      runtimeTransportToken: url ? 'fixture-remote-token' : null, generation: remote.generation + 1 };
    hostState = { ...hostState, workspaceRuntimeUrls: { ...hostState.workspaceRuntimeUrls, 'remote-project': url as any } };
    desktopStreamRegistry.updateHostEndpoint({ hostId: 'build', runtimeUrl: url, runtimeTransportToken: remote.runtimeTransportToken, generation: remote.generation, workspaceIds: remote.workspaceIds });
    emitHost(); spaceListeners.forEach(listener => listener(snapshot()));
  };
  Object.assign((window as any).chatRecovery, {
    streamingContent: (id: string) => getStreamingContentSnapshot('remote-project', id)?.content,
    streamText: (id: string, content: string, done = false) => {
      const current = getChatStreamSnapshot('remote-project', id);
      const user = current.messages.find(message => message.role === 'user') ?? {
        id: 'background-user', role: 'user' as const, content: 'Describe retained Spaces',
        contentParts: [{ type: 'text' as const, content: 'Describe retained Spaces' }], createdAt: new Date().toISOString(),
      };
      useChatStreamStore.getState().hydrateFromStreamState('remote-project', id, {
        ...current, status: done ? 'done' : 'streaming', streamingMessageId: done ? null : 'background-answer',
        lastUsage: { input_tokens: 120, output_tokens: 80, total_tokens: 200, context_tokens: 200, context_window: 1000 },
        messages: [user, { id: 'background-answer', role: 'assistant', content, contentParts: [{ type: 'text', content }] }],
      });
    },
    compactChat: (id: string, summary: string) => {
      const current = getChatStreamSnapshot('remote-project', id);
      useChatStreamStore.getState().hydrateFromStreamState('remote-project', id, {
        ...current, status: 'done', streamingMessageId: null,
        messages: [{ id: 'retained-compaction', role: 'system', content: `[compacted] ${summary}`,
          metadata: { summary, segment_seq: 1 }, contentParts: [{ type: 'text', content: summary }] }],
      });
    },
    history: (id: string) => {
      const current = getChatStreamSnapshot('remote-project', id);
      useChatStreamStore.getState().hydrateFromStreamState('remote-project', id, {
        ...current, status: 'done', streamingMessageId: null,
        messages: Array.from({ length: 80 }, (_, index) => {
          const content = `History answer ${index}. This message belongs to the retained machine.`;
          return { id: `history-${index}`, role: 'assistant' as const, content, contentParts: [{ type: 'text' as const, content }] };
        }),
      });
    },
    hydration: (id: string) => useChatStreamStore.getState().hydrationByChatId[chatStreamKey('remote-project', id)],
    activityPlan: (workspaceId: string, chatId: string, ready: boolean) => useChatStreamStore.setState(state => ({
      planReviewStateByChatId: { ...state.planReviewStateByChatId, [chatStreamKey(workspaceId, chatId)]: ready },
    })),
    loaded: (id: string, workspaceId = 'remote-project') => useChatStreamStore.getState().chatsById[chatStreamKey(workspaceId, id)]?.title,
    localStatus: (status: string) => {
      hostState = { ...hostState, runtimeStatus: status, runtimeUrl: status === 'ready' ? 'http://local.test' : null as any,
        runtimeError: status === 'error' ? 'Local fixture runtime stopped' : null,
        workspaceRuntimeUrls: { ...hostState.workspaceRuntimeUrls, 'local-project': status === 'ready' ? 'http://local.test' : null as any } };
      emitHost();
    },
    disconnect: () => replaceEndpoint(null),
    runtimeFailure: (failure: NonNullable<SpaceSummary['failure']>) => {
      replaceEndpoint(null);
      remote = { ...remote, status: 'runtime_failed', failure, error: failure.message };
      spaceListeners.forEach(listener => listener(snapshot()));
    },
    replaceEndpoint,
    logout: () => {
      hostState = { ...hostState, user: null as any };
      emitHost(); desktopStreamRegistry.disconnectAll(); client.clear();
    },
    login: (id: string) => {
      desktopStreamRegistry.setLocalRuntimeUrl('http://local.test');
      hostState = { ...hostState, user: { id, email: `${id}@example.test` } };
      emitHost();
    },
  });
  function App() {
    const user = useUser();
    const [target, setTarget] = useState({ chatId: 'remote-chat', workspaceId: 'remote-project' });
    const [duplicate, setDuplicate] = useState(false);
    const [primary, setPrimary] = useState(true);
    const [primaryVisible, setPrimaryVisible] = useState(true);
    Object.assign((window as any).chatRecovery, {
      showChat: (chatId: string, workspaceId = 'remote-project') => setTarget({ chatId, workspaceId }),
      duplicate: setDuplicate,
      primary: setPrimary,
      primaryVisible: setPrimaryVisible,
    });
    // Auxiliary windows have the global Space provider, but deliberately do
    // not mount the main window's navigation, chat-dock, or sidebar providers.
    if (petMode) return <SpaceProvider><TooltipProvider>
      <main className="h-screen bg-background text-foreground"><PetChatPanel /></main>
    </TooltipProvider></SpaceProvider>;
    if (filesMode) return <SpaceProvider><ChatProvider><TooltipProvider><SpaceNavigationProvider>
      <main className="h-screen bg-background text-foreground"><WorkspaceFilesPanel workspaceId="remote-project" /></main>
    </SpaceNavigationProvider></TooltipProvider></ChatProvider></SpaceProvider>;
    if (shellMode) return <IssueStoreProvider><SpaceProvider><ChatProvider><TooltipProvider><SpaceNavigationProvider>
      <Outlet /><AppNotificationCenter />
    </SpaceNavigationProvider></TooltipProvider></ChatProvider></SpaceProvider></IssueStoreProvider>;
    if (memoryMode) return <SpaceProvider><ChatProvider><TooltipProvider><SidebarProvider><SpaceNavigationProvider>
      <main className="h-screen w-full bg-background text-foreground" hidden={!primaryVisible}>
        {user && <ConversationSurfaceVisibility visible={primaryVisible}><ConversationMiniDock
          paneId="memory-pane" workspaceId="remote-project" chatId="memory-chat"
          renderChatPanel={() => <textarea aria-label="Retained draft" defaultValue="Keep this draft" />} />
        </ConversationSurfaceVisibility>}
      </main>
    </SpaceNavigationProvider></SidebarProvider></TooltipProvider></ChatProvider></SpaceProvider>;
    if (newChatMode) return <SpaceProvider><ChatProvider><TooltipProvider><SidebarProvider><SpaceNavigationProvider>
      <main className="flex h-screen w-full flex-col bg-background text-foreground">{user && <NewChatSurface />}</main>
    </SpaceNavigationProvider></SidebarProvider></TooltipProvider></ChatProvider></SpaceProvider>;
    if (capabilitiesMode) return <SpaceProvider><ChatProvider><TooltipProvider><SidebarProvider><SpaceNavigationProvider>
      <main className="h-screen w-full min-w-0 bg-background text-foreground"><CapabilityComposer /></main>
    </SpaceNavigationProvider></SidebarProvider></TooltipProvider></ChatProvider></SpaceProvider>;
    return <SpaceProvider><ChatProvider><TooltipProvider><SidebarProvider><SpaceNavigationProvider><main className="flex h-screen w-full bg-background text-foreground">
      {user && primary && <section key="primary" data-primary-chat hidden={!primaryVisible} className="h-full min-w-0 flex-1"><ConversationSurfaceVisibility visible={primaryVisible}><ChatShell {...target} paneId="recovery-primary" /></ConversationSurfaceVisibility></section>}
      {user && duplicate && <section key="duplicate" className="h-full min-w-0 flex-1"><ChatShell {...target} paneId="recovery-duplicate" /></section>}
    </main></SpaceNavigationProvider></SidebarProvider></TooltipProvider></ChatProvider></SpaceProvider>;
  }
  const root = createRootRoute({ component: App });
  const layout = createRoute({ getParentRoute: () => root, id: '_app', component: AppLayout });
  const page = createRoute({ getParentRoute: () => shellMode ? layout : root, path: shellMode ? 'settings' : '$',
    component: recoverySettingsMode ? () => <SettingsPage initialSection="advanced" /> : gitlabSettingsMode ? () => <SettingsPage initialSection="integrations" /> : shellMode ? () => <label>Retained page<input aria-label="Retained draft" defaultValue="Keep this draft" /></label> : undefined });
  const routerOptions = { routeTree: root.addChildren(shellMode ? [layout.addChildren([page])] : [page]), history: createMemoryHistory({ initialEntries: [shellMode ? '/settings' : newChatMode ? '/workspace/local-project/chat/new' : '/workspace/remote-project/chat/remote-chat'] }) };
  const router = createRouter(routerOptions);
  Object.assign((window as any).chatRecovery, { navigate: (href: string) => router.navigate({ href }), href: () => router.state.location.href });
  createRoot(document.getElementById('root')!).render(<React.StrictMode><PostHogProvider client={flags as any}><QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider></PostHogProvider></React.StrictMode>);
}
void boot();
