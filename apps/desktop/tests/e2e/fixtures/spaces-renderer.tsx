import React, { useState, useLayoutEffect, useRef } from 'react';
import { useUser } from '../../../src/renderer/src/providers/host-state-provider';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider, useRouterState } from '@tanstack/react-router';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import sidebar from '../../../../../packages/localization/renderer/en/sidebar.json';
import common from '../../../../../packages/localization/renderer/en/common.json';
import marketplace from '../../../../../packages/localization/renderer/en/marketplace.json';
import workspace from '../../../../../packages/localization/renderer/en/workspace.json';
import errors from '../../../../../packages/localization/renderer/en/errors.json';
import notifications from '../../../../../packages/localization/renderer/en/notifications.json';
import settings from '../../../../../packages/localization/renderer/en/settings.json';
import chat from '../../../../../packages/localization/renderer/en/chat.json';
import { SSH_AUTHENTICATION_READY_SEQUENCE } from '../../../src/shared/terminal-types';
import { SpaceProvider, useActiveSpace } from '../../../src/renderer/src/providers/space-provider';
import { SpaceSwitcher } from '../../../src/renderer/src/features/spaces/components/SpaceSwitcher';
import { SpaceNavigationProvider, useSpaceNavigation } from '../../../src/renderer/src/features/spaces/SpaceNavigationProvider';
import { HandoffProvider } from '../../../src/renderer/src/features/handoff/HandoffProvider';
import { ConversationSurfaceVisibility } from '../../../src/renderer/src/chat-dock/conversation-visibility';
import { useSpaceProjectActivation } from '../../../src/renderer/src/features/spaces/use-space-project-activation';
import { useWorkspaceRestore } from '../../../src/renderer/src/features/workspace/hooks/use-workspace-restore';
import { SSHWorkspaceSetup } from '../../../src/renderer/src/features/workspace/components/SSHWorkspaceSetup';
import { AppChromeThemeBridge } from '../../../src/renderer/src/shell/AppChromeThemeBridge';
import { useSpaceTransition } from '../../../src/renderer/src/features/spaces/use-space-transition';
import { useSpaceTheme } from '../../../src/renderer/src/features/spaces/use-space-theme';
import type { SpaceSummary, SpacesSnapshot } from '../../../src/shared/space-types';
import { RuntimeFilesystemClient } from 'cairnly-runtime-bindings/filesystem';
import { RuntimeGitClient } from 'cairnly-runtime-bindings/git';
import { MarketplacePage } from '../../../src/renderer/src/features/marketplace/components/MarketplacePage';
import { TooltipProvider } from '../../../src/renderer/src/ui/tooltip';
import { shortcutsManager } from '../../../src/renderer/src/features/settings/lib/shortcuts-store';
import { useWorkspaceChats } from '../../../src/renderer/src/features/workspace/hooks/use-workspace-chats';
import { RemoteWorkspaceConnectionNotice } from '../../../src/renderer/src/features/workspace/components/RemoteWorkspaceConnectionNotice';
import { ActiveSpaceConnectionNotice } from '../../../src/renderer/src/features/spaces/components/SpaceConnectionNotice';
import { Sidebar } from '../../../src/renderer/src/shell/Sidebar';
import { SidebarProvider } from '../../../src/renderer/src/ui/sidebar';
import { queryKeys } from '../../../src/renderer/src/lib/query-keys';
import type { WorkspaceSessionResult } from '../../../src/renderer/src/lib/rpc';
import { SettingsPage } from '../../../src/renderer/src/features/settings/components/SettingsPage';
import { MemoryBrowser } from '../../../src/renderer/src/features/memory/components/MemoryBrowser';
import { usePublishedNotificationToasts } from '../../../src/renderer/src/features/notifications/notification-store';
import '../../../src/renderer/src/globals.css';

void i18next.use(initReactI18next).init({ lng: 'en', initImmediate: false, interpolation: { escapeValue: false }, resources: { en: { sidebar, common, marketplace, workspace, errors, notifications, settings, chat } } });
const localProjects = [
  { id: 'local-project', label: 'Desktop', workspace_root: '/local/desktop' },
  { id: 'local-second', label: 'Website', workspace_root: '/local/website' },
];
const remoteProjects = [
  { id: 'remote-project', label: 'Runtime', remoteRoot: '/remote/runtime', host: 'build.internal', user: 'dev', port: 22 },
  { id: 'remote-second', label: 'Services', remoteRoot: '/remote/services', host: 'build.internal', user: 'dev', port: 22 },
  { id: 'foreign-project', label: 'Another host', remoteRoot: '/foreign', host: 'other.internal', user: 'dev', port: 22 },
];
const local: SpaceSummary = {
  id: 'space_local', kind: 'local', name: 'This Mac', icon: 'monitor', color: '#66c2e9', surface: '#ffeecc',
  isActive: true, status: 'connected', connected: true, runtimeUrl: 'http://local.test',
  runtimeTransportToken: null, generation: 0, hostId: null, workspaceIds: localProjects.map(project => project.id),
  lastActiveWorkspaceId: 'local-project', error: null, failure: null, connection: null,
};
let snapshot: SpacesSnapshot = { activeSpaceId: local.id, spaces: [local, {
  ...local, id: 'space_remote', kind: 'ssh', name: 'Build', icon: 'server', color: '#a78bfa', surface: '#ccd0da',
  isActive: false, runtimeUrl: 'http://remote.test', hostId: 'remote', workspaceIds: ['remote-project', 'remote-second'],
  lastActiveWorkspaceId: 'remote-project', connection: { host: 'build.internal', user: 'dev', port: 22 },
}] };
const listeners = new Set<(snapshot: SpacesSnapshot) => void>();
const bootstrapListeners = new Set<(progress: { hostId: string; phase: string; message: string }) => void>();
const connectionLog: string[] = [];
const forceRestarts: unknown[] = [];
const lifecycleRequests: unknown[] = [];
let releaseForceRestart: (() => void) | null = null;
const accountListeners = new Set<() => void>();
const publish = () => {
  listeners.forEach((listener) => listener(structuredClone(snapshot)));
  // AppLayout normally invalidates this navigation query on host-state IPC.
  void queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() });
};
const calls: string[] = [];
const removedProjectReads: string[] = [];
const navigation: Array<string | null> = [];
const focusedProjects: Array<string | null> = [];
const activatedSpaces: string[] = [];
const focusCompletions: Array<WorkspaceSessionResult | null> = [];
const focusWaiters: Array<() => void> = [];
const spacePreferenceSaves: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
let holdSpacePreferenceSave = false;
let holdProjectFocus = false;
let restoreRequests = 0;
let releaseRestore: ((result: unknown) => void) | null = null;
const creations: unknown[] = [];
const projectCreations: unknown[] = [];
const projectAppearanceUpdates: Array<{ id: string; patch: unknown }> = [];
const projectAppearanceSaves: Array<() => void> = [];
let holdProjectAppearance = false;
const fileRequests: unknown[] = [];
const completed: string[] = [];
const disposedPickers: string[] = [];
const pickerRequests: unknown[] = [];
const killedPtys: string[] = [];
const ptyWrites: Array<{ id: string; data: string }> = [];
const createdPtys: Array<{ id: string; options: unknown }> = [];
let releasePicker: (() => void) | null = null;
let holdPicker = false;
let pickerNumber = 0;
let failCreation = false;
let holdSave = false;
let releaseSave: (() => void) | null = null;
let saveAttempts = 0;
let release: (() => void) | null = null;
let holdRemote = false;
let holdInitialSpaces = true;
const initialSpaceReads: Array<() => void> = [];
let failRemote = false;
let failSelectionWithoutConnectionFailure = false;
let remoteFailureStatus: 'unreachable' | 'runtime_failed' = 'unreachable';
let failCreated = false;
let disconnectCreatedBeforeReply = false;
let holdCreated = false;
let releaseCreated: (() => void) | null = null;
let requireAuthentication = false;
let pendingAuthPty: string | null = null;
const ptyListeners = new Set<(id: string, data: string) => void>();
let holdChats = false;
const chatReleases: Array<() => void> = [];
let holdCatalog = false;
let failCatalog = false;
let failChats = false;
let chatCount = 1;
let holdPreferences = false;
let failPreferences = false;
const preferenceReads: Array<() => void> = [];
let holdPreferenceSave = false;
let failPreferenceSave = false;
let releasePreferenceSave: (() => void) | null = null;
const preferenceWrites: unknown[] = [];
const savedPreferences = new Map<string, unknown>();
let holdMemory = false;
let failMemory = false;
let memoryPaths = ['MEMORY.md', 'note.md'];
let memoryDefaultPath = 'MEMORY.md';
const memoryReads: Array<() => void> = [];
let holdMemoryResolver = false;
const memoryResolvers: Array<() => void> = [];
const catalogReleases: Array<() => void> = [];
const reconnects: string[] = [];
const sidebarActions: unknown[] = [];
const handoffPreflights: unknown[] = [];
const worktreeRequests: unknown[] = [];
let releaseWorktree: (() => void) | null = null;
let releaseReconnect: (() => void) | null = null;
let failReconnect = false;
let holdHostLookup = false;
let releaseHostLookup: (() => void) | null = null;
let holdFolderInventory = false;
const folderInventoryWaiters: Array<() => void> = [];
let folderInventoryObserver: QueryObserver | null = null;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
Object.assign(window, {
  spaceTest: { calls, removedProjectReads, navigation, focusedProjects, creations, projectCreations, fileRequests, completed, disposedPickers, pickerRequests, killedPtys, ptyWrites, createdPtys, reconnects, sidebarActions, handoffPreflights, worktreeRequests, forceRestarts, lifecycleRequests,
    runtimeForWorkspace: (id: string | null) => snapshot.spaces.find(space => space.connected && space.workspaceIds.includes(id ?? ''))?.runtimeUrl ?? null,
    stopFailure: () => {
      failRemote = true; remoteFailureStatus = 'runtime_failed';
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id === 'space_remote'
        ? { ...space, connected: false, runtimeUrl: null, status: 'runtime_failed', error: 'Previous Runtime survived',
          failure: { kind: 'runtime_startup', code: 'runtime_stop_failed', phase: 'start', message: 'Previous Runtime survived', retryable: false, canForceStop: true, forceStopId: 'force-1' } }
        : space) }; publish();
    },
    releaseForceRestart: () => releaseForceRestart?.(),
    progress: (message: string) => {
      connectionLog.push(JSON.stringify({ timestamp: '2026-09-29T12:00:00Z', level: 'info', event: 'bootstrap.progress', detail: { message } }));
      bootstrapListeners.forEach(listener => listener({ hostId: 'remote', phase: 'starting', message }));
    },
    holdFolderInventory: () => {
      holdFolderInventory = true;
      folderInventoryObserver = new QueryObserver(queryClient, {
        queryKey: queryKeys.remoteWorkspaces(),
        queryFn: () => (window as any).electronAPI.listRemoteWorkspaces(),
      });
      folderInventoryObserver.subscribe(() => {});
      void folderInventoryObserver.refetch();
    },
    folderInventoryPending: () => folderInventoryWaiters.length,
    releaseFolderInventory: () => {
      holdFolderInventory = false;
      folderInventoryWaiters.splice(0).forEach(resolve => resolve());
      folderInventoryObserver?.destroy();
      folderInventoryObserver = null;
    },
    focusCompletions, activatedSpaces,
    holdFocus: () => { holdProjectFocus = true; },
    focusPending: () => focusWaiters.length,
    releaseFocus: () => { holdProjectFocus = false; focusWaiters.splice(0).forEach(resolve => resolve()); },
    holdSpacePreferenceSave: () => { holdSpacePreferenceSave = true; },
    spacePreferenceSavesPending: () => spacePreferenceSaves.length,
    releaseSpacePreferenceSave: (success = true) => {
      holdSpacePreferenceSave = false;
      const pending = spacePreferenceSaves.shift();
      if (success) pending?.resolve(); else pending?.reject(new Error('Previous Space save failed'));
    },
    releaseWorktree: () => releaseWorktree?.(),
    restoreRequests: () => restoreRequests,
    releaseRestore: (result: unknown) => releaseRestore?.(result),
    accountId: 'alice',
    initialSpacesPending: () => initialSpaceReads.length,
    releaseInitialSpaces: () => { holdInitialSpaces = false; initialSpaceReads.splice(0).forEach(resolve => resolve()); },
    lifecycle: { phase: 'ready' },
    setLifecycle: (phase: string) => { (window as any).spaceTest.lifecycle = { phase }; accountListeners.forEach(listener => listener()); },
    setAccount: (id: string | null) => { (window as any).spaceTest.accountId = id; accountListeners.forEach(listener => listener()); },
    subscribeAccount: (listener: () => void) => { accountListeners.add(listener); return () => accountListeners.delete(listener); },
    cachedCatalog: () => queryClient.getQueryCache().findAll({ predicate: query => String(query.meta?.spaceCache).includes('marketplace') }).map(query => query.state.data),
    releaseReconnect: () => releaseReconnect?.(),
    failReconnect: () => { failReconnect = true; },
    holdHostLookup: () => { holdHostLookup = true; releaseHostLookup = null; },
    hostLookupPending: () => releaseHostLookup !== null,
    releaseHostLookup: () => { holdHostLookup = false; releaseHostLookup?.(); },
    setRemoteAuthentication: () => {
      requireAuthentication = true;
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id === 'space_remote' ? { ...space, connected: false, runtimeUrl: null, status: 'unreachable',
        failure: { code: 'ssh_auth_required', kind: 'authentication', phase: 'ssh', message: 'SSH authentication required', retryable: true, interactiveAuthRequired: true } } : space) };
      publish();
    },
    holdChats: () => { holdChats = true; },
    releaseChats: () => { holdChats = false; chatReleases.splice(0).forEach(resolve => resolve()); },
    holdCatalog: () => { holdCatalog = true; },
    releaseCatalog: () => { holdCatalog = false; catalogReleases.splice(0).forEach(resolve => resolve()); },
    failCatalog: (value: boolean) => { failCatalog = value; },
    failChats: (value: boolean) => { failChats = value; },
    chatCount: (value: number) => { chatCount = value; },
    holdPreferences: () => { holdPreferences = true; },
    failPreferences: (value: boolean) => { failPreferences = value; },
    releasePreferences: () => { holdPreferences = false; preferenceReads.splice(0).forEach(resolve => resolve()); },
    holdPreferenceSave: () => { holdPreferenceSave = true; },
    failPreferenceSave: (value: boolean) => { failPreferenceSave = value; },
    releasePreferenceSave: () => { holdPreferenceSave = false; releasePreferenceSave?.(); },
    preferenceWrites,
    clearPreferencesCache: () => queryClient.removeQueries({ predicate: query => JSON.stringify(query.queryKey).includes('customization') }),
    cachedPreferences: () => queryClient.getQueryCache().findAll({ predicate: query => JSON.stringify(query.queryKey).includes('customization') }).map(query => query.state.data),
    refreshPreferences: () => { void queryClient.invalidateQueries({ predicate: query => JSON.stringify(query.queryKey).includes('customization') }); },
    holdMemory: () => { holdMemory = true; },
    failMemory: (value: boolean) => { failMemory = value; },
    setMemoryIndex: (paths: string[], defaultPath = 'MEMORY.md') => { memoryPaths = paths; memoryDefaultPath = defaultPath; },
    releaseMemory: () => { holdMemory = false; memoryReads.splice(0).forEach(resolve => resolve()); },
    memoryPending: () => memoryReads.length,
    holdMemoryResolver: () => { holdMemoryResolver = true; },
    memoryResolverPending: () => memoryResolvers.length,
    releaseMemoryResolver: () => { holdMemoryResolver = false; memoryResolvers.splice(0).forEach(resolve => resolve()); },
    clearMemoryCache: () => queryClient.removeQueries({ predicate: query => String(query.meta?.spaceCache).includes('"memory"') }),
    cachedMemory: () => queryClient.getQueryCache().findAll({ predicate: query => String(query.meta?.spaceCache).includes('"memory"') }).map(query => query.state.data),
    refreshMemoryCache: () => { void queryClient.invalidateQueries({ predicate: query => String(query.meta?.spaceCache).includes('"memory"') }); },
    expireMemoryCache: () => queryClient.getQueryCache().findAll({ predicate: query => String(query.meta?.spaceCache).includes('"memory"') && query.state.data !== undefined }).forEach(query => {
      queryClient.setQueryData(query.queryKey, query.state.data, { updatedAt: Date.now() - 31 * 60_000 });
    }),
    restoreMemoryProjects: () => {
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id === 'space_remote' ? { ...space, workspaceIds: ['remote-project', 'remote-second'] } : space) };
      publish();
    },
    failedQuery: (host: string) => queryClient.getQueryCache().getAll().some(query => JSON.stringify(query.queryKey).includes(host) && query.state.status === 'error'),
    hasResponse: (host: string) => queryClient.getQueryCache().getAll().some(query => JSON.stringify(query.queryKey).includes(host) && query.state.data !== undefined),
    expireSavedChats: () => queryClient.getQueryCache().findAll({ predicate: query => String(query.meta?.spaceCache).includes('workspace-chats') && query.state.data !== undefined }).forEach(query => {
      queryClient.setQueryData(query.queryKey, query.state.data, { updatedAt: Date.now() - 31 * 60_000 });
    }),
    setRemoteEndpoint: (runtimeUrl: string | null, generation: number) => {
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id === 'space_remote'
        ? { ...space, runtimeUrl, generation, connected: Boolean(runtimeUrl), status: runtimeUrl ? 'connected' : 'unreachable', ...(runtimeUrl ? { error: null, failure: null } : {}) }
        : space) };
      publish();
    },
    setRemoteStatus: (status: SpaceSummary['status']) => {
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id === 'space_remote'
        ? { ...space, status, connected: status === 'connected', runtimeUrl: status === 'connected' ? 'http://remote.test' : null }
        : space) };
      publish();
    },
    setRemoteFailure: (failure: SpaceSummary['failure']) => {
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id === 'space_remote'
        ? { ...space, failure } : space) };
      publish();
    },
    resetCreatedSpaces: () => { snapshot = { activeSpaceId: local.id, spaces: snapshot.spaces.filter(space => !space.id.startsWith('created-')).map(space => ({ ...space, isActive: space.id === local.id })) }; publish(); navigation.length = 0; },
    holdPicker: () => { holdPicker = true; },
    releasePicker: () => { holdPicker = false; releasePicker?.(); },
    failCreation: () => { failCreation = true; },
    holdSave: () => { holdSave = true; },
    releaseSave: () => { holdSave = false; releaseSave?.(); },
    saveAttempts: () => saveAttempts,
    projectAppearanceUpdates,
    holdProjectAppearance: () => { holdProjectAppearance = true; },
    releaseProjectAppearance: () => { holdProjectAppearance = false; projectAppearanceSaves.splice(0).forEach(resolve => resolve()); },
    shortcuts: shortcutsManager,
    clearRemoteProjects: () => {
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.kind === 'ssh' ? { ...space, workspaceIds: [] } : space) };
      publish();
    },
    hold: () => { holdRemote = true; },
    release: () => { holdRemote = false; release?.(); },
    fail: (value = true, status: 'unreachable' | 'runtime_failed' = 'unreachable') => { failRemote = value; remoteFailureStatus = status; },
    failSelection: (value: boolean) => { failSelectionWithoutConnectionFailure = value; },
    holdCreated: () => { holdCreated = true; },
    failCreated: () => { failCreated = true; },
    disconnectCreatedBeforeReply: () => { disconnectCreatedBeforeReply = true; },
    requireAuthentication: () => { requireAuthentication = true; },
    pendingAuthPty: () => pendingAuthPty,
    authenticate: () => { requireAuthentication = false; if (pendingAuthPty) ptyListeners.forEach(listener => listener(pendingAuthPty!, SSH_AUTHENTICATION_READY_SEQUENCE)); pendingAuthPty = null; },
    releaseCreated: () => { holdCreated = false; releaseCreated?.(); },
    snapshot: () => snapshot,
    savedActiveSpace: (id: string) => {
      snapshot = { ...snapshot, activeSpaceId: id, spaces: snapshot.spaces.map(space => ({ ...space, isActive: space.id === id })) };
      publish();
    },
  },
  electronAPI: {
    createWorktreeWorkspace: async (sourceWorkspaceId: string, request: unknown, owner: unknown) => {
      worktreeRequests.push({ sourceWorkspaceId, request, owner });
      await new Promise<void>(resolve => { releaseWorktree = resolve; });
      return { id: 'created-worktree', label: 'Feature', workspace_root: '/worktrees/feature' };
    },
    platform: 'darwin', customTitleBar: false,
    restoreLastActiveWorkspace: () => { restoreRequests += 1; return new Promise(resolve => { releaseRestore = resolve; }); },
    getCurrentFolder: async () => null,
    getDefaultSSHConfigPath: async () => '/test/.ssh/config',
    listSSHHosts: async () => [{ name: 'test-ssh', hostname: 'ssh.test', user: 'dev', port: 2222, identityFile: '/test/key' }],
    sshPickerConnect: async (request: unknown) => {
      pickerRequests.push(request);
      const sessionId = `picker-${++pickerNumber}`;
      if (holdPicker) await new Promise<void>(resolve => { releasePicker = resolve; });
      return { sessionId };
    },
    sshPickerDispose: async (id: string) => { disposedPickers.push(id); },
    fsListChildren: async ({ path, scope }: { path: string; scope: unknown }) => {
      fileRequests.push({path, scope});
      return { scope, root: null, path: path === '~' ? '/home/dev' : path, parent: '/', entries: [], truncated: false };
    },
    addRemoteWorkspace: async (request: unknown) => {
      projectCreations.push(request);
      return { id: 'created-project', kind: 'ssh', spaceId: 'created-2' };
    },
    updateRemoteWorkspace: async (id: string, patch: unknown) => {
      projectAppearanceUpdates.push({ id, patch });
      if (holdProjectAppearance) await new Promise<void>(resolve => { projectAppearanceSaves.push(resolve); });
      return { id, kind: 'ssh', spaceId: 'created-2' };
    },
    createSshSpace: async ({ preferences, ...connection }: any) => {
      saveAttempts += 1;
      if (failCreation) { failCreation = false; throw new Error('Setup unavailable. Try again.'); }
      if (holdSave) await new Promise<void>(resolve => { releaseSave = resolve; });
      creations.push({ ...connection, preferences });
      const created: SpaceSummary = { ...local, id: `created-${creations.length}`, kind: 'ssh', ...preferences,
        isActive: false, connection, hostId: connection.host, workspaceIds: [], lastActiveWorkspaceId: null,
        connected: false, status: 'idle', runtimeUrl: null, color: '#45c995' };
      snapshot = { ...snapshot, spaces: [...snapshot.spaces, created] };
      publish();
      return created;
    },
    ptyCreate: async (id: string, options: unknown) => {
      createdPtys.push({ id, options });
      if (requireAuthentication) { pendingAuthPty = id; return { ok: true }; }
      return { ok: true, replay: SSH_AUTHENTICATION_READY_SEQUENCE };
    },
    ptyResize: () => {}, ptyWrite: (id: string, data: string) => { ptyWrites.push({ id, data }); }, ptyKill: (id: string) => { killedPtys.push(id); },
    onPtyData: (listener: (id: string, data: string) => void) => { ptyListeners.add(listener); return () => ptyListeners.delete(listener); }, onPtyExit: () => () => {},
    // Hand-off only needs to be reachable here; its transfer has its own suite.
    onHandoffProgress: () => () => {},
    handoffPreflight: (request: unknown) => { handoffPreflights.push(request); return new Promise(() => {}); },
    listSpaces: async () => {
      if (holdInitialSpaces) await new Promise<void>(resolve => initialSpaceReads.push(resolve));
      return structuredClone(snapshot);
    },
    disconnectSpace: async (request: any) => {
      lifecycleRequests.push({ action: 'disconnect', ...request });
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id === request.spaceId
        ? { ...space, connected: false, runtimeUrl: null, status: 'idle', generation: space.generation + 1 } : space) };
      publish();
      return structuredClone(snapshot);
    },
    removeSpace: async (request: any) => {
      lifecycleRequests.push({ action: 'remove', ...request });
      snapshot = { activeSpaceId: snapshot.activeSpaceId === request.spaceId ? 'space_local' : snapshot.activeSpaceId,
        spaces: snapshot.spaces.filter(space => space.id !== request.spaceId) };
      publish();
      return structuredClone(snapshot);
    },
    onSpacesChanged: (listener: (snapshot: SpacesSnapshot) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    listRemoteHosts: async () => {
      if (holdHostLookup) await new Promise<void>(resolve => { releaseHostLookup = resolve; });
      return snapshot.spaces.filter(space => space.kind === 'ssh').map(space => ({
      ...space.connection, id: space.hostId, label: space.name, status: space.status, connected: space.connected,
      runtimeUrl: space.runtimeUrl, generation: space.generation, attempts: 0, error: space.error, failure: space.failure,
      logFilePath: '/logs/connection.log', connectedAt: null, localPort: null, remotePort: null,
      workspaces: space.workspaceIds.map(id => ({ ...space.connection, ...remoteProjects.find(project => project.id === id), id, hostId: space.hostId, kind: 'ssh', createdAt: 0, runtimeUrl: space.runtimeUrl, connected: space.connected })),
      }));
    },
    onSshBootstrapProgress: (listener: (progress: { hostId: string; phase: string; message: string }) => void) => { bootstrapListeners.add(listener); return () => bootstrapListeners.delete(listener); },
    readRemoteHostConnectionLog: async () => ({ path: '/fixture/connection.log', content: connectionLog.join('\n'), sizeBytes: connectionLog.join('\n').length, modifiedAtMs: Date.now(), truncated: false }),
    onSshHostStateChanged: () => () => {},
    forceRestartSpace: async (request: { spaceId: string; accountId: string; generation: number }) => {
      forceRestarts.push(request);
      await new Promise<void>(resolve => { releaseForceRestart = resolve; });
      failRemote = false;
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id === request.spaceId
        ? { ...space, status: 'connected', connected: true, runtimeUrl: 'http://remote.test', generation: space.generation + 1, error: null, failure: null }
        : space) }; publish();
      return { hostId: 'remote', runtimeUrl: 'http://remote.test', runtimeTransportToken: 'fresh-token', generation: request.generation + 1, workspaceIds: ['remote-project', 'remote-second'] };
    },
    connectSpace: async (id: string) => {
      reconnects.push(id);
      await new Promise<void>(resolve => { releaseReconnect = resolve; });
      if (failReconnect) { failReconnect = false; throw new Error('Connection refused: test diagnostic'); }
      snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id === id
        ? { ...space, status: 'connected', connected: true, runtimeUrl: 'http://reconnected.test', generation: space.generation + 1, error: null, failure: null }
        : space) };
      publish();
      return { hostId: 'remote', runtimeUrl: 'http://reconnected.test', runtimeTransportToken: 'fixture-token', generation: 5, workspaceIds: ['remote-project', 'remote-second'] };
    },
    listLocalWorkspaces: async () => localProjects,
    listRemovedLocalWorkspaces: async () => {
      removedProjectReads.push(snapshot.activeSpaceId);
      return [];
    },
    listRemoteWorkspaces: async () => {
      if (holdFolderInventory) await new Promise<void>(resolve => { folderInventoryWaiters.push(resolve); });
      return remoteProjects;
    },
    refreshWorkspaceGitStates: async () => ({}),
    activateSpace: async (id: string) => {
      activatedSpaces.push(id);
      if (id.startsWith('created-')) completed.push(id);
      snapshot = { ...snapshot, activeSpaceId: id, spaces: snapshot.spaces.map((space) => ({ ...space, isActive: space.id === id })) };
      publish();
      if (failSelectionWithoutConnectionFailure) throw new Error('Could not save the Space selection');
      if (id.startsWith('created-')) {
        if (holdCreated) await new Promise<void>(resolve => { releaseCreated = resolve; });
        if (failCreated) {
          failCreated = false;
          throw new Error('Runtime unavailable. Try again.');
        }
        if (requireAuthentication) {
          snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id === id ? { ...space, failure: { kind: 'authentication', code: 'ssh_auth_required', phase: 'ssh', message: 'Authentication required', retryable: true, interactiveAuthRequired: true } } : space) };
          publish();
          throw new Error('Authentication required');
        }
        snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id === id ? { ...space, connected: true, status: 'connected', runtimeUrl: 'http://created.test', failure: null } : space) };
        publish();
      }
      if (id === 'space_remote' && holdRemote) await new Promise<void>((resolve) => { release = resolve; });
      if (id === 'space_remote' && failRemote) {
        snapshot = { ...snapshot, spaces: snapshot.spaces.map((space) => space.id === id ? { ...space, connected: false, runtimeUrl: null, status: remoteFailureStatus, error: 'Offline' } : space) };
        publish();
        throw new Error('Offline');
      }
      if (id === 'space_remote') {
        snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id === id && !space.connected
          ? { ...space, connected: true, runtimeUrl: 'http://remote.test', status: 'connected', error: null, failure: null }
          : space) };
        publish();
      }
      if (id.startsWith('created-') && disconnectCreatedBeforeReply) {
        disconnectCreatedBeforeReply = false;
        snapshot = { ...snapshot, spaces: snapshot.spaces.map(space => space.id === id
          ? { ...space, connected: false, runtimeUrl: null, status: 'idle', error: 'Connection was interrupted' } : space) };
        publish();
      }
      return { activated: snapshot.activeSpaceId === id, snapshot: structuredClone(snapshot), endpoint: null };
    },
    activateWorkspace: async (id: string | null) => {
      focusedProjects.push(id);
      if (!id) return null;
      const space = snapshot.spaces.find(space => space.workspaceIds.includes(id));
      if (!space) throw new Error('Unknown project');
      const result: WorkspaceSessionResult = {
        workspaceId: id, kind: space.kind, hostId: space.hostId,
        runtimeUrl: space.runtimeUrl, runtimeTransportToken: space.runtimeTransportToken,
        generation: space.generation, workspaceIds: [...space.workspaceIds], connected: space.connected,
      };
      if (holdProjectFocus) await new Promise<void>(resolve => { focusWaiters.push(resolve); });
      return result;
    },
    updateSpacePreferences: async (id: string, preferences: object) => {
      snapshot = { ...snapshot, spaces: snapshot.spaces.map((space) => space.id === id ? { ...space, ...preferences } : space) };
      publish();
      // Main saves/publishes synchronously; only the IPC reply is delayed.
      if (holdSpacePreferenceSave) await new Promise<void>((resolve, reject) => spacePreferenceSaves.push({ resolve, reject }));
      return structuredClone(snapshot);
    },
  },
});
window.fetch = async (input, init) => {
  const request = new Request(input, init);
  calls.push(request.url);
  const path = new URL(request.url).pathname;
  const memoryMatch = path.match(/^\/api\/(?:workspaces\/([^/]+)\/)?memory(?:\/(.+))?$/);
  if (memoryMatch) {
    const owner = `${(window as any).spaceTest.accountId}: ${new URL(request.url).host} ${memoryMatch[1] ?? 'global'}`;
    const filePath = memoryMatch[2] ? decodeURIComponent(memoryMatch[2]) : null;
    const response = filePath ? {
      path: filePath, markdown: `${owner} ${filePath} content${filePath === 'MEMORY.md' ? '\n\n[Saved note](./note.md)' : ''}`,
      metadata: { kind: filePath === 'MEMORY.md' ? 'index' : 'entry', name: 'Saved note', slug: 'note', type: 'project' },
    } : { default_path: memoryDefaultPath, files: memoryPaths.map(path =>
      path === 'MEMORY.md' ? { path, name: 'Index', kind: 'file' }
        : { path, name: 'Saved note', kind: 'file', type: 'project' }) };
    if (holdMemory) await new Promise<void>(resolve => memoryReads.push(resolve));
    if (failMemory) throw new Error('Fixture memory refresh failed');
    return new Response(JSON.stringify(response), { headers: { 'Content-Type': 'application/json' } });
  }
  if (path === '/api/customization') {
    const account = (window as any).spaceTest.accountId;
    const preferenceKey = JSON.stringify([account, new URL(request.url).origin]);
    if (request.method === 'PUT') {
      const body = await request.json();
      preferenceWrites.push({ url: request.url, account, body });
      if (holdPreferenceSave) await new Promise<void>(resolve => { releasePreferenceSave = resolve; });
      if (failPreferenceSave) throw new Error('Fixture preference save failed');
      savedPreferences.set(preferenceKey, body);
      return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    }
    const response = savedPreferences.get(preferenceKey) ?? { tone: 'default', custom_instructions: `${account}: ${new URL(request.url).host} preferences` };
    if (holdPreferences) await new Promise<void>(resolve => preferenceReads.push(resolve));
    if (failPreferences) throw new Error('Fixture preference refresh failed');
    return new Response(JSON.stringify(response), { headers: { 'Content-Type': 'application/json' } });
  }
  if (path.includes('/chats')) {
    if (path === '/api/chats/archived') return new Response(JSON.stringify([{
      chat_id: 'archived-local-chat', workspace_id: 'local-project', title: 'Archived desktop chat',
      status: 'archived', is_archived: true, created_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z',
    }]), { headers: { 'Content-Type': 'application/json' } });
    if (holdChats) await new Promise<void>(resolve => chatReleases.push(resolve));
    if (failChats) throw new Error('Fixture chat refresh failed');
    const count = Math.min(chatCount, Number(new URL(request.url).searchParams.get('limit') ?? 5));
    const chats = path.endsWith('/pinned') ? [] : Array.from({ length: count }, (_, index) => ({ chat_id: index ? `fixture-chat-${index}` : 'fixture-chat', title: `${new URL(request.url).host} chat${index ? ` ${index}` : ''}`, created_at: '2026-09-24T00:00:00Z', updated_at: '2026-09-24T00:00:00Z', is_pinned: false, is_archived: false }));
    return new Response(JSON.stringify(chats), { headers: { 'Content-Type': 'application/json' } });
  }
  if (holdCatalog) await new Promise<void>(resolve => catalogReleases.push(resolve));
  if (failCatalog) throw new Error('Fixture catalog refresh failed');
  const params = new URL(request.url).searchParams;
  // The Store's skills.sh list: two skills, then a second page.
  if (path === '/api/store/community/skills') {
    const host = new URL(request.url).host;
    const page = Number(params.get('page') ?? 0);
    const skill = (name: string, display: string) => ({ skill_id: `acme/skills/${name}`, item_id: `acme/skills/${name}`, display_name: display, store_type: 'community', install_source: 'community' });
    const items = page === 0
      ? [skill('test-skill', `${host} skill`), skill('other-skill', `${host} operations skill`), skill('community-0', `${host} community 0`)]
      : [skill(`community-${page}`, `${host} community ${page}`)];
    return new Response(JSON.stringify({ items, page, has_more: page === 0 }), { headers: { 'Content-Type': 'application/json' } });
  }
  if (path === '/api/store/community/mcp-servers') {
    return new Response(JSON.stringify({ items: [], cursor: null, has_more: false }), { headers: { 'Content-Type': 'application/json' } });
  }
  const data = path === '/api/skills' || path === '/api/store/mcp-servers' ? []
      : path.startsWith('/api/mcp/config') ? { mcp_servers: { 'fixture-server': { env: { API_KEY: 'fixture-secret-only' }, headers: { Authorization: 'fixture-secret-only' } } }, runtime_mcp_servers: [{ id: 'runtime-server', name: 'Runtime service', source: 'runtime', runtime_managed: true, env: { API_KEY: 'fixture-secret-only' } }] }
      : { items: [], mcp_servers: {} };
  return new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
};

function ChatCacheProbe() {
  const { activeSpace, runtimeUrl } = useActiveSpace();
  const chats = useWorkspaceChats(runtimeUrl, activeSpace.workspaceIds[0], activeSpace.workspaceIds[0] ?? '', true, activeSpace.kind === 'ssh');
  Object.assign((window as any).spaceTest, { retryChats: chats.refetch });
  return <div data-chat-cache data-placeholder={chats.isPlaceholderData} data-error={chats.isError}>{chats.data?.recentChats.map(chat => chat.title).join(',') ?? 'Loading'}</div>;
}

const ignoreFocusResult = () => {};
const recordFocusResult = (session: WorkspaceSessionResult | null) => { focusCompletions.push(session); };
function RestoreProbe() { useWorkspaceRestore(); return null; }
function SessionClearProbe() {
  const account = useUser()?.id;
  const previous = useRef(account);
  useLayoutEffect(() => {
    if (previous.current !== account) queryClient.clear();
    previous.current = account;
  }, [account]);
  return null;
}
function ProjectFocusProbe() {
  const pathname = useRouterState({ select: state => state.location.pathname });
  const workspaceId = /^\/workspace\/([^/]+)\/chat\//.exec(pathname)?.[1] ?? null;
  useSpaceProjectActivation(workspaceId, { enabled: true, onActivated: recordFocusResult, onError: ignoreFocusResult });
  return null;
}

function SidebarProbe() {
  const { spaces, runtimeUrl } = useActiveSpace();
  const urls = Object.fromEntries(spaces.flatMap(space => space.workspaceIds.map(id => [id, space.runtimeUrl])));
  const action = (name: string) => (...args: unknown[]) => { sidebarActions.push([name, ...args]); };
  return <SidebarProvider><Sidebar runtimeUrl={runtimeUrl} workspaceRuntimeUrls={urls} isAuthenticated sshAvailable
    userName="Space tester" userEmail="spaces@example.test"
    onOpenProfile={action('profile')} onOpenSettings={action('settings')} onOpenFeedback={action('issue')}
    onSelectFolder={action('selectFolder')} onNewChat={action('newChat')} onNewChatInWorkspace={action('newChatInWorkspace')}
    onOpenChat={action('open')} onOpenChatInSplit={action('split')} onRenameChat={action('rename')}
    onPinChat={action('pin')} onArchiveChat={action('archive')} onForkChat={action('fork')}
    onEditWorkspace={async () => {}} onDeleteWorkspace={async () => { throw new Error('Unexpected local delete'); }}
  /></SidebarProvider>;
}

function App() {
  const theme = useSpaceTheme();
  const navigationOwner = useSpaceNavigation();
  Object.assign((window as any).spaceTest, { captureSelection: navigationOwner.captureSelection });
  const { activeSpace, spaces, runtimeUrl, activateSpace, activatingSpaceId, isReady } = useActiveSpace();
  const projectedAccount = useUser()?.id;
  Object.assign((window as any).spaceTest, { spacesReady: () => isReady, projectedAccount: () => projectedAccount });
  const publishedToasts = usePublishedNotificationToasts();
  Object.assign((window as any).spaceTest, { publishedToasts: () => publishedToasts });
  const ref = useSpaceTransition(activeSpace.id, spaces.map((space) => space.id));
  const [probe, setProbe] = useState(0);
  const [showMarketplace, setShowMarketplace] = useState(false);
  const [showAddProject, setShowAddProject] = useState<'ssh' | null>(null);
  const [showChatCache, setShowChatCache] = useState(false);
  const [showConnectionNotice, setShowConnectionNotice] = useState(false);
  const [showActiveNotice, setShowActiveNotice] = useState(false);
  const [showRestore, setShowRestore] = useState(false);
  const [showSidebar, setShowSidebar] = useState(false);
  const [showPreferences, setShowPreferences] = useState(false);
  const [memoryProjectId, setMemoryProjectId] = useState<string | null>(null);
  const [memoryVisible, setMemoryVisible] = useState(true);
  const [memoryResolverUrl, setMemoryResolverUrl] = useState<string | null>(null);
  Object.assign((window as any).spaceTest, { projectMemory: setMemoryProjectId, memoryResolver: setMemoryResolverUrl, memoryVisible: setMemoryVisible });
  Object.assign((window as any).spaceTest, { preferences: setShowPreferences });
  Object.assign((window as any).spaceTest, { restore: setShowRestore, sidebar: (show: boolean) => { setShowChatCache(false); setShowSidebar(show); } });
  // Expose the actual provider action to exercise concurrent requests and WAAPI.
  Object.assign((window as any).spaceTest, { activate: activateSpace, marketplace: (show = true) => setShowMarketplace(show), addProject: () => setShowAddProject('ssh'), chatCache: (show: boolean) => { setShowMarketplace(false); setShowChatCache(show); }, connectionNotice: (show: boolean) => { setShowChatCache(false); setShowMarketplace(false); setShowConnectionNotice(show); }, activeNotice: (show = true) => { setShowMarketplace(false); setShowConnectionNotice(false); setShowActiveNotice(show); } });
  return <div className="cairnly-app-shell flex h-screen gap-2 p-2">
    <SessionClearProbe />
    {spaces.map(space => <div key={space.id} data-space-dock={space.id} hidden={space.id !== activeSpace.id}>
      <input aria-label={`Draft ${space.id}`} />
    </div>)}
    <ProjectFocusProbe />
    {showRestore && <RestoreProbe />}
    <div role="listbox" aria-label="Typeahead menu" style={{ display: 'none' }} />
    <AppChromeThemeBridge />
    {showSidebar ? <SidebarProbe /> : <aside className="flex w-60 shrink-0 flex-col text-sidebar-foreground">
      <div ref={ref} data-space-content className="flex flex-col gap-3 px-3 py-6">
        <span className="text-xs text-sidebar-muted-foreground">PROJECTS</span>
        <span>{activeSpace.workspaceIds[0]}</span>
        <span className="text-xs text-sidebar-muted-foreground">{activeSpace.connected ? 'Connected' : 'Offline'}</span>
      </div>
      <div className="mt-auto"><SpaceSwitcher variant="footer" allowCreate /></div>
    </aside>}
    <main className="cairnly-work-canvas flex flex-1 flex-col justify-center gap-5 p-12 text-foreground">
      <h1 className="text-3xl font-medium">Good morning</h1>
      <div className="flex items-center gap-2 text-sm"><span>Work on</span><SpaceSwitcher variant="inline" /></div>
      <div className="rounded-xl border p-4 text-muted-foreground">Start a conversation in this Space…</div>
      <button data-probe disabled={!runtimeUrl} onClick={async () => {
        if (!runtimeUrl) return;
        await new RuntimeFilesystemClient(runtimeUrl, activeSpace.workspaceIds[0]).listChildren({});
        await new RuntimeGitClient(runtimeUrl, activeSpace.workspaceIds[0]).status();
        setProbe((value) => value + 1);
      }}>Check Runtime APIs ({probe})</button>
      <output data-active-space={activeSpace.id} data-activating={activatingSpaceId ?? ''} data-space-theme={typeof theme === 'string' ? theme : theme?.id ?? 'app'}>{runtimeUrl ?? 'Disconnected'}</output>
      {showChatCache && <ChatCacheProbe />}
      {showActiveNotice && <ActiveSpaceConnectionNotice />}
      {showConnectionNotice && <div data-connection-panes className="flex min-w-0 flex-col gap-2">
        <RemoteWorkspaceConnectionNotice workspaceId="remote-project" context="existing-chat" />
        <RemoteWorkspaceConnectionNotice workspaceId="remote-second" context="existing-chat" />
      </div>}
      {showMarketplace && <MarketplacePage />}
      {showAddProject && <div data-add-project className="fixed inset-0 bg-background">
        <SSHWorkspaceSetup spaceId={activeSpace.id} onBack={() => setShowAddProject(null)} onComplete={(id) => { navigation.push(id); setShowAddProject(null); }} /></div>}
      {showPreferences && <div data-space-settings className="fixed inset-0 bg-background"><SettingsPage /></div>}
      {memoryProjectId && <div data-project-memory hidden={!memoryVisible} className="fixed inset-0 bg-background"><ConversationSurfaceVisibility visible={memoryVisible}><MemoryBrowser
        scope="workspace" workspaceId={memoryProjectId} runtimeUrl={spaces.find(space => space.workspaceIds.includes(memoryProjectId))?.runtimeUrl ?? null}
        resolveRuntimeUrl={memoryResolverUrl ? async () => {
          if (holdMemoryResolver) await new Promise<void>(resolve => memoryResolvers.push(resolve));
          return memoryResolverUrl;
        } : undefined}
        title="Project memory" description="Saved project notes" /></ConversationSurfaceVisibility></div>}
    </main>
  </div>;
}
const rootRoute = createRootRoute({ component: () => <SpaceNavigationProvider><HandoffProvider><App /></HandoffProvider></SpaceNavigationProvider> });
const pageRoute = createRoute({ getParentRoute: () => rootRoute, path: '$' });
const router = createRouter({ routeTree: rootRoute.addChildren([pageRoute]), history: createMemoryHistory({ initialEntries: ['/workspace'] }) });
router.subscribe('onResolved', event => navigation.push(event.toLocation.href));
Object.assign((window as any).spaceTest, { navigate: (href: string) => router.navigate({ href }), href: () => router.state.location.href });
createRoot(document.getElementById('root')!).render(<React.StrictMode><QueryClientProvider client={queryClient}><TooltipProvider><SpaceProvider><RouterProvider router={router} /></SpaceProvider></TooltipProvider></QueryClientProvider></React.StrictMode>);
