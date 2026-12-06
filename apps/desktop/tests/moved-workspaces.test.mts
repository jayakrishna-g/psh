import assert from 'node:assert/strict';
import test from 'node:test';

import type { QueryClient } from '@tanstack/react-query';
import type { WorkspaceSummaryResponse } from 'cairnly-runtime-bindings/api';
import type { DesktopStoreSchema, StoredLocalWorkspace } from '../src/main/config/store.ts';
import {
  followMovedLocalWorkspace,
  listsRemoteFolder,
  mergeWorkspaceRecords,
  movedToFromError,
  MAX_REMEMBERED_WORKSPACE_MOVES,
  reconcileWorkspaceIds,
  rememberedWorkspaceMoves,
  renameWorkspaceReferences,
  replaceLocalWorkspaceRecordId,
  runtimeMovedTo,
  sameLocalWorkspaceRoot,
} from '../src/main/workspaces/moved-workspaces.ts';
import {
  changedSpaceWorkspaceIds,
  FOLLOW_RETRY_AFTER_MS,
  installMovedWorkspaceRecovery,
  notFoundWorkspaceId,
  refreshChangedSpaceProjects,
} from '../src/renderer/src/lib/moved-workspaces.ts';
import { useChatUiStore } from '../src/renderer/src/chat-dock/chat-ui-store.ts';
import { moveDockPanelsToWorkspace } from '../src/renderer/src/chat-dock/dock-actions.ts';
import {
  carryWorkspaceMoves,
  installWorkspaceMoveReplay,
  renameRecentChats,
  renameSnoozeKeys,
  renameWorkspaceIds,
} from '../src/renderer/src/lib/workspace-moves.ts';
import { useRecentChatsStore } from '../src/renderer/src/features/chat/state/recent-chats.ts';
import { useChatSnoozeStore } from '../src/renderer/src/state/chat-snooze-store.ts';
import { useSidebarUiStore } from '../src/renderer/src/state/sidebar-ui-store.ts';
import { useUnreadChatsStore } from '../src/renderer/src/state/unread-chats-store.ts';

const OLD = 'ws_aaaaaaaaaaaa';
const NEW = 'ws_bbbbbbbbbbbb';

function project(id: string, root: string): StoredLocalWorkspace {
  return {
    id,
    kind: 'local',
    label: root.split('/').at(-1)!,
    workspaceRoot: root,
    workspaceKey: `local://${root}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };
}

function createStore(initial: Partial<DesktopStoreSchema>) {
  const values = {
    workspaces: [],
    spaces: [],
    lastActiveWorkspaceId: null,
    ...initial,
  } as unknown as DesktopStoreSchema;
  return {
    get<K extends keyof DesktopStoreSchema>(key: K): DesktopStoreSchema[K] {
      return values[key];
    },
    set<K extends keyof DesktopStoreSchema>(key: K, value: DesktopStoreSchema[K]): void {
      values[key] = value;
    },
    values,
  };
}

/** The runtime's 404 for a folded id, as cairnly-runtime-bindings parses it. */
function notFound(workspaceId: string, movedTo?: string) {
  return Object.assign(new Error('Workspace not found'), {
    status: 404,
    code: 'workspace_not_found',
    request_id: 'req-1',
    details: { code: 'workspace_not_found', workspace_id: workspaceId, ...(movedTo ? { moved_to: movedTo } : {}) },
  });
}

/** A runtime that folded OLD into NEW, both registrations of `root`. */
function runtime(roots: Record<string, string>, moved: Record<string, string> = { [OLD]: NEW }) {
  const asked: string[] = [];
  const getWorkspace = async (workspaceId: string): Promise<WorkspaceSummaryResponse> => {
    asked.push(workspaceId);
    const root = roots[workspaceId];
    if (root) return { workspace_id: workspaceId, workspace_root: root };
    throw notFound(workspaceId, moved[workspaceId]);
  };
  return { getWorkspace, asked };
}

test('a folded project takes the id its chats moved to, everywhere it was remembered', async () => {
  const store = createStore({
    workspaces: [project(OLD, '/repo/ai_tools'), project('ws_cccccccccccc', '/repo/docs')],
    lastActiveWorkspaceId: OLD,
    spaces: [{ id: 'local', lastActiveWorkspaceId: OLD }] as never,
  });
  const { getWorkspace } = runtime({ [NEW]: '/repo/ai_tools' });

  assert.equal(await followMovedLocalWorkspace(store, OLD, getWorkspace), NEW);

  assert.deepEqual(store.values.workspaces.map((workspace) => workspace.id), [NEW, 'ws_cccccccccccc']);
  // The record keeps its name and look; only the id changes.
  assert.equal(store.values.workspaces[0].label, 'ai_tools');
  assert.equal(store.values.lastActiveWorkspaceId, NEW);
  assert.equal((store.values.spaces[0] as { lastActiveWorkspaceId: string }).lastActiveWorkspaceId, NEW);
});

test('when the surviving id is already listed, the stale record is dropped', async () => {
  const store = createStore({ workspaces: [project(OLD, '/repo/ai_tools'), project(NEW, '/repo/ai_tools')] });
  const { getWorkspace } = runtime({ [NEW]: '/repo/ai_tools' });

  assert.equal(await followMovedLocalWorkspace(store, OLD, getWorkspace), NEW);
  assert.deepEqual(store.values.workspaces.map((workspace) => workspace.id), [NEW]);
});

test('a dropped record\'s name and look carry over when only it had them', () => {
  const store = createStore({
    workspaces: [
      { ...project(OLD, '/repo/ai_tools'), label: 'AI tools', appearance: { icon: 'rocket', color: 'blue' } as never,
        createdAt: '2025-12-01T00:00:00.000Z' },
      project(NEW, '/repo/ai_tools'),
    ],
  });

  replaceLocalWorkspaceRecordId(store, OLD, NEW);

  assert.deepEqual(store.values.workspaces.map((workspace) => workspace.id), [NEW]);
  assert.equal(store.values.workspaces[0].label, 'AI tools');
  assert.deepEqual(store.values.workspaces[0].appearance, { icon: 'rocket', color: 'blue' });
  assert.equal(store.values.workspaces[0].createdAt, '2025-12-01T00:00:00.000Z');

  // What the survivor chose itself wins.
  const own = mergeWorkspaceRecords(
    { ...project(NEW, '/repo/ai_tools'), label: 'Tools', appearance: { icon: 'star', color: 'red' } as never },
    { ...project(OLD, '/repo/ai_tools'), label: 'AI tools', appearance: { icon: 'rocket', color: 'blue' } as never },
  );
  assert.equal(own.label, 'Tools');
  assert.deepEqual(own.appearance, { icon: 'star', color: 'red' });
});

test('folder paths compare case-insensitively only on Windows', () => {
  assert.ok(sameLocalWorkspaceRoot('C:\\Users\\dev\\Repo', 'c:\\users\\dev\\repo', 'win32'));
  assert.ok(!sameLocalWorkspaceRoot('/repo/AI', '/repo/ai', 'linux'));
  assert.ok(sameLocalWorkspaceRoot('/repo/ai/', '/repo/ai', 'linux'));
});

test('a project is never moved onto another folder, or when nothing moved', async () => {
  const elsewhere = createStore({ workspaces: [project(OLD, '/repo/ai_tools')] });
  assert.equal(await followMovedLocalWorkspace(elsewhere, OLD, runtime({ [NEW]: '/repo/other' }).getWorkspace), null);
  assert.deepEqual(elsewhere.values.workspaces.map((workspace) => workspace.id), [OLD]);

  const live = createStore({ workspaces: [project(OLD, '/repo/ai_tools')] });
  const liveRuntime = runtime({ [OLD]: '/repo/ai_tools' });
  assert.equal(await followMovedLocalWorkspace(live, OLD, liveRuntime.getWorkspace), null);
  assert.deepEqual(liveRuntime.asked, [OLD]);

  const gone = createStore({ workspaces: [project(OLD, '/repo/ai_tools')] });
  assert.equal(await followMovedLocalWorkspace(gone, OLD, runtime({}, {}).getWorkspace), null);
  assert.deepEqual(gone.values.workspaces.map((workspace) => workspace.id), [OLD]);

  const unknown = createStore({ workspaces: [] });
  assert.equal(await followMovedLocalWorkspace(unknown, OLD, runtime({}).getWorkspace), null);
});

test('only the runtime\'s coded 404 counts as a move', () => {
  assert.equal(movedToFromError(notFound(OLD, NEW)), NEW);
  assert.equal(movedToFromError(notFound(OLD)), null);
  assert.equal(movedToFromError(Object.assign(notFound(OLD, NEW), { status: 500 })), null);
  assert.equal(movedToFromError(new Error('Workspace not found')), null);
});

test('the renderer asks main once per folded id and refetches both projects\' chats', async () => {
  let onError: ((error: unknown) => void) | undefined;
  const intercept = ((interceptor: { onError: (error: unknown) => void }) => {
    onError = interceptor.onError;
    return () => {};
  }) as never;
  const invalidated: unknown[] = [];
  const queryClient = {
    invalidateQueries: async (filters: { queryKey: unknown }) => { invalidated.push(filters.queryKey); },
  } as unknown as QueryClient;
  const followed: string[] = [];

  installMovedWorkspaceRecovery(queryClient, async (workspaceId) => {
    followed.push(workspaceId);
    return NEW;
  }, intercept);

  onError!(notFound(OLD, NEW));
  onError!(notFound(OLD, NEW)); // the pinned list fails the same way
  onError!(Object.assign(new Error('nope'), { status: 500 }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(followed, [OLD]);
  assert.ok(invalidated.some((key) => JSON.stringify(key).includes(OLD)));
  assert.ok(invalidated.some((key) => JSON.stringify(key).includes(NEW)));
  assert.equal(notFoundWorkspaceId(notFound(NEW)), NEW);
  assert.equal(notFoundWorkspaceId({ status: 404, code: 'not_found' }), null);
});

test('a 404 after a failed follow tries again once the pause is over', async () => {
  let onError: ((error: unknown) => void) | undefined;
  const intercept = ((interceptor: { onError: (error: unknown) => void }) => {
    onError = interceptor.onError;
    return () => {};
  }) as never;
  const invalidated: unknown[] = [];
  const queryClient = {
    invalidateQueries: async (filters: { queryKey: unknown }) => { invalidated.push(filters.queryKey); },
  } as unknown as QueryClient;
  const followed: string[] = [];
  // Main is not ready, then finds nothing, then resolves the move.
  const answers: Array<() => Promise<string | null>> = [
    async () => { throw new Error('No handler registered for workspace:follow-moved'); },
    async () => null,
    async () => NEW,
  ];
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  let clock = 1_000;

  installMovedWorkspaceRecovery(queryClient, (workspaceId) => {
    followed.push(workspaceId);
    return answers.shift()!();
  }, intercept, () => clock);

  onError!(notFound(OLD, NEW));
  await settle();
  assert.deepEqual(followed, [OLD], 'rejected follow');
  assert.deepEqual(invalidated, []);

  onError!(notFound(OLD, NEW));
  await settle();
  assert.deepEqual(followed, [OLD], 'every refetch does not ask again right away');

  clock += FOLLOW_RETRY_AFTER_MS;
  onError!(notFound(OLD, NEW));
  await settle();
  assert.deepEqual(followed, [OLD, OLD], 'a rejected follow does not use up the id');
  assert.deepEqual(invalidated, []);

  clock += FOLLOW_RETRY_AFTER_MS;
  onError!(notFound(OLD, NEW));
  await settle();
  assert.deepEqual(followed, [OLD, OLD, OLD], 'a null follow does not use up the id');
  assert.ok(invalidated.some((key) => JSON.stringify(key).includes(NEW)));

  onError!(notFound(OLD, NEW));
  await settle();
  assert.deepEqual(followed, [OLD, OLD, OLD], 'once followed, the id is not asked about again');
});

test('a follow whose refetch failed retries the refetch, not the follow', async () => {
  let onError: ((error: unknown) => void) | undefined;
  const intercept = ((interceptor: { onError: (error: unknown) => void }) => {
    onError = interceptor.onError;
    return () => {};
  }) as never;
  let failRefetch = true;
  const invalidated: unknown[] = [];
  const queryClient = {
    invalidateQueries: async (filters: { queryKey: unknown }) => {
      if (failRefetch) throw new Error('query cache unavailable');
      invalidated.push(filters.queryKey);
    },
  } as unknown as QueryClient;
  let follows = 0;
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  installMovedWorkspaceRecovery(queryClient, async () => { follows += 1; return NEW; }, intercept);

  onError!(notFound(OLD, NEW));
  await settle();
  assert.equal(follows, 1);
  assert.deepEqual(invalidated, []);

  failRefetch = false;
  onError!(notFound(OLD, NEW));
  await settle();
  assert.equal(follows, 1, 'main already renamed the record; following again would find nothing');
  assert.ok(invalidated.some((key) => JSON.stringify(key).includes(NEW)));

  onError!(notFound(OLD, NEW));
  await settle();
  const count = invalidated.length;
  onError!(notFound(OLD, NEW));
  await settle();
  assert.equal(invalidated.length, count, 'done once refetched');
});

test('404s that arrive while a follow is in flight share it', async () => {
  let onError: ((error: unknown) => void) | undefined;
  const intercept = ((interceptor: { onError: (error: unknown) => void }) => {
    onError = interceptor.onError;
    return () => {};
  }) as never;
  const queryClient = { invalidateQueries: async () => {} } as unknown as QueryClient;
  let calls = 0;
  let release!: (movedTo: string | null) => void;
  let clock = 0;

  installMovedWorkspaceRecovery(queryClient, () => {
    calls += 1;
    return new Promise((resolve) => { release = resolve; });
  }, intercept, () => clock);

  onError!(notFound(OLD, NEW));
  onError!(notFound(OLD, NEW));
  onError!(notFound(OLD, NEW));
  assert.equal(calls, 1);

  release(null);
  await new Promise((resolve) => setImmediate(resolve));
  clock += FOLLOW_RETRY_AFTER_MS;
  onError!(notFound(OLD, NEW));
  assert.equal(calls, 2, 'the in-flight guard clears once the follow settles');
});

test('the id re-check re-registers only the projects the runtime no longer lists', async () => {
  const records = [{ id: OLD }, { id: 'ws_cccccccccccc' }, { id: 'ws_dddddddddddd' }];
  const reregistered: string[] = [];
  const failed: string[] = [];

  const moves = await reconcileWorkspaceIds(
    records,
    async () => ['ws_cccccccccccc', NEW].map((workspace_id) => ({ workspace_id, workspace_root: '/repo' })),
    async (record) => {
      reregistered.push(record.id);
      if (record.id === 'ws_dddddddddddd') throw new Error('runtime unavailable');
      return NEW; // its folder resolves to the workspace the chats were folded into
    },
    (record) => failed.push(record.id),
  );

  assert.deepEqual(reregistered, [OLD, 'ws_dddddddddddd']);
  assert.deepEqual(moves, [{ from: OLD, to: NEW }]);
  assert.deepEqual(failed, ['ws_dddddddddddd'], 'one failure does not stop the others');
});

test('the re-check registers only the projects the caller allows', async () => {
  const listed = [{ workspace_id: NEW, workspace_root: '/srv/repo/' }];
  const reregistered: string[] = [];
  const LINKED = 'ws_ffffffffffff';
  const records = [
    { id: OLD, remoteRoot: '/srv/repo' },
    { id: 'ws_dddddddddddd', remoteRoot: '/srv/deleted' },
    // Saved through a symlink; the runtime lists the resolved path, but says where the id went.
    { id: LINKED, remoteRoot: '/tmp/linked' },
  ];
  const forwards: Record<string, string> = { [LINKED]: NEW };

  const moves = await reconcileWorkspaceIds(
    records,
    async () => listed,
    async (record) => { reregistered.push(record.id); return NEW; },
    () => {},
    async (record, registered) => listsRemoteFolder(registered, record.remoteRoot) || record.id in forwards,
  );

  // A remote folder the runtime knows nothing of is not registered anew.
  assert.deepEqual(reregistered, [OLD, LINKED]);
  assert.deepEqual(moves, [{ from: OLD, to: NEW }, { from: LINKED, to: NEW }]);
});

test('a project re-registered under its own id is no move, and no saved projects means no listing', async () => {
  let listed = 0;
  const list = async () => { listed += 1; return []; };
  assert.deepEqual(await reconcileWorkspaceIds([], list, async () => NEW), []);
  assert.equal(listed, 0);
  assert.deepEqual(await reconcileWorkspaceIds([{ id: OLD }], list, async () => OLD), []);
});

test('renaming a project\'s references moves only the selections that named it', () => {
  const store = createStore({
    lastActiveWorkspaceId: OLD,
    spaces: [{ id: 'a', lastActiveWorkspaceId: OLD }, { id: 'b', lastActiveWorkspaceId: 'ws_cccccccccccc' }] as never,
  });

  renameWorkspaceReferences(store, OLD, NEW);

  assert.equal(store.values.lastActiveWorkspaceId, NEW);
  assert.deepEqual((store.values.spaces as Array<{ lastActiveWorkspaceId: string }>).map((space) => space.lastActiveWorkspaceId),
    [NEW, 'ws_cccccccccccc']);
});

test('a Space snapshot with changed project ids refreshes the project and chat lists', async () => {
  const snapshot = (spaces: Record<string, string[]>) => ({
    activeSpaceId: 'space_local',
    spaces: Object.entries(spaces).map(([id, workspaceIds]) => ({ id, workspaceIds })),
  }) as never;
  assert.deepEqual(changedSpaceWorkspaceIds(undefined, snapshot({ space_local: [OLD] })), []);
  assert.deepEqual(changedSpaceWorkspaceIds(
    snapshot({ space_local: [OLD, 'ws_cccccccccccc'] }), snapshot({ space_local: ['ws_cccccccccccc', OLD] })), []);
  assert.deepEqual(changedSpaceWorkspaceIds(
    snapshot({ space_local: [OLD, 'ws_cccccccccccc'] }), snapshot({ space_local: [NEW, 'ws_cccccccccccc'] })).sort(),
  [OLD, NEW].sort());
  assert.deepEqual(changedSpaceWorkspaceIds(
    snapshot({ space_local: [], space_ssh: [OLD] }), snapshot({ space_local: [] })), [OLD], 'a removed Space');

  const invalidated: unknown[] = [];
  const queryClient = {
    invalidateQueries: async (filters: { queryKey: unknown }) => { invalidated.push(filters.queryKey); },
  } as unknown as QueryClient;
  await refreshChangedSpaceProjects(queryClient, []);
  assert.deepEqual(invalidated, []);
  await refreshChangedSpaceProjects(queryClient, [OLD, NEW]);
  const keys = invalidated.map((key) => JSON.stringify(key));
  for (const expected of ['["workspaces"]', '["remoteWorkspaces"]', '["remoteHosts"]']) {
    assert.ok(keys.includes(expected), expected);
  }
  assert.ok(keys.some((key) => key.includes(OLD)) && keys.some((key) => key.includes(NEW)));
});

test('renderer state kept by project id follows a move', () => {
  const ids = [OLD, 'ws_cccccccccccc'];
  assert.deepEqual(renameWorkspaceIds(ids, [{ from: OLD, to: NEW }]), [NEW, 'ws_cccccccccccc']);
  assert.deepEqual(renameWorkspaceIds([OLD, NEW], [{ from: OLD, to: NEW }]), [NEW], 'pinned under both ids');
  assert.equal(renameWorkspaceIds(ids, [{ from: 'ws_eeeeeeeeeeee', to: NEW }]), ids, 'untouched when nothing moved');

  const until = { [`${OLD}:chat_1`]: 5, [`${NEW}:chat_1`]: 9, [`${OLD}:chat_2`]: 7, 'ws_cccccccccccc:chat_3': 1 };
  assert.deepEqual(renameSnoozeKeys(until, [{ from: OLD, to: NEW }]), {
    [`${NEW}:chat_1`]: 9,
    [`${NEW}:chat_2`]: 7,
    'ws_cccccccccccc:chat_3': 1,
  });

  const chats = [
    { workspaceId: OLD, chatId: 'chat_1', title: 'one' },
    { workspaceId: NEW, chatId: 'chat_1', title: 'one, newer' },
    { workspaceId: OLD, chatId: 'chat_2', title: null },
  ];
  assert.deepEqual(renameRecentChats(chats, [{ from: OLD, to: NEW }]), [
    { workspaceId: NEW, chatId: 'chat_1', title: 'one' },
    { workspaceId: NEW, chatId: 'chat_2', title: null },
  ]);
});

test('a move carries pins, expanded rows, recent chats, snoozes and unread cursors', async () => {
  useSidebarUiStore.setState({ pinnedWorkspaceIds: [OLD], expandedWorkspaceIds: [OLD, 'ws_cccccccccccc'] });
  useRecentChatsStore.setState({ chats: [{ workspaceId: OLD, chatId: 'chat_1', title: 't' }] });
  useChatSnoozeStore.setState({ until: { [`${OLD}:chat_1`]: 42 } });
  useUnreadChatsStore.setState({
    scopeReady: false,
    activities: {
      chat_1: { workspaceId: OLD, chatTitle: 't', lastCompletedId: 'c1', lastCompletedAt: 1, lastReadId: null },
    },
  });
  useChatUiStore.getState().setComposerDraft(OLD, 'chat_1', 'Unsent work to keep');
  useChatUiStore.getState().patchChatSidePanelState(OLD, 'chat_1', { activeTool: 'git' });

  const carried = carryWorkspaceMoves([{ from: OLD, to: NEW }]);
  await new Promise((resolve) => setImmediate(resolve));
  // Unread cursors are read in per account; the rename waits for that.
  assert.equal(useUnreadChatsStore.getState().activities.chat_1.workspaceId, OLD);
  useUnreadChatsStore.setState({ scopeReady: true });
  await carried;

  assert.deepEqual(useSidebarUiStore.getState().pinnedWorkspaceIds, [NEW], 'a pinned project keeps its pin');
  assert.deepEqual(useSidebarUiStore.getState().expandedWorkspaceIds, [NEW, 'ws_cccccccccccc']);
  assert.deepEqual(useRecentChatsStore.getState().chats, [{ workspaceId: NEW, chatId: 'chat_1', title: 't' }]);
  assert.deepEqual(useChatSnoozeStore.getState().until, { [`${NEW}:chat_1`]: 42 });
  assert.equal(useUnreadChatsStore.getState().activities.chat_1.workspaceId, NEW);
  assert.equal(useChatUiStore.getState().getComposerDraft(NEW, 'chat_1'), 'Unsent work to keep', 'an unsent draft follows');
  assert.equal(useChatUiStore.getState().getComposerDraft(OLD, 'chat_1'), '');
  assert.equal(useChatUiStore.getState().getChatSidePanelState(NEW, 'chat_1')?.activeTool, 'git');

  // Reading the chat under its new id now clears it.
  await useUnreadChatsStore.getState().markRead('chat_1', NEW);
  assert.equal(useUnreadChatsStore.getState().activities.chat_1.lastReadId, 'c1');
});

test('moves main kept are replayed when a renderer starts, and live ones applied as they come', async () => {
  useSidebarUiStore.setState({ pinnedWorkspaceIds: [OLD, 'ws_cccccccccccc'] });
  useUnreadChatsStore.setState({ scopeReady: true });
  let announce!: (moves: Array<{ from: string; to: string }>) => void;
  let unsubscribed = false;

  const uninstall = installWorkspaceMoveReplay({
    onWorkspacesMoved: (callback) => { announce = callback; return () => { unsubscribed = true; }; },
    // A move made before this window existed.
    listWorkspaceMoves: async () => [{ from: OLD, to: NEW }],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(useSidebarUiStore.getState().pinnedWorkspaceIds, [NEW, 'ws_cccccccccccc']);

  announce([{ from: 'ws_cccccccccccc', to: 'ws_dddddddddddd' }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(useSidebarUiStore.getState().pinnedWorkspaceIds, [NEW, 'ws_dddddddddddd']);

  uninstall();
  assert.ok(unsubscribed);
});

test('every record rename is kept for renderers that start later, bounded', () => {
  const store = createStore({ workspaces: [project(OLD, '/repo/ai_tools')] });
  replaceLocalWorkspaceRecordId(store, OLD, NEW);
  assert.deepEqual(rememberedWorkspaceMoves(store), [{ from: OLD, to: NEW }]);

  for (let index = 0; index < MAX_REMEMBERED_WORKSPACE_MOVES + 5; index += 1) {
    replaceLocalWorkspaceRecordId(store, `ws_from_${index}`, `ws_to_${index}`);
  }
  const kept = rememberedWorkspaceMoves(store);
  assert.equal(kept.length, MAX_REMEMBERED_WORKSPACE_MOVES);
  assert.deepEqual(kept.at(-1), { from: `ws_from_${MAX_REMEMBERED_WORKSPACE_MOVES + 4}`, to: `ws_to_${MAX_REMEMBERED_WORKSPACE_MOVES + 4}` });
});

test('the runtime\'s fold forward is read from its 404, and nothing else counts', async () => {
  const { getWorkspace } = runtime({ [NEW]: '/srv/repo' });
  assert.equal(await runtimeMovedTo(OLD, getWorkspace), NEW);
  assert.equal(await runtimeMovedTo(NEW, getWorkspace), null, 'still registered');
  assert.equal(await runtimeMovedTo('ws_eeeeeeeeeeee', runtime({}, {}).getWorkspace), null, 'unknown, no forward');
  await assert.rejects(runtimeMovedTo(OLD, async () => { throw new Error('connection reset'); }), /connection reset/);
});

test('a later move announced before the replay of an earlier one still ends on the newest id', async () => {
  const C = 'ws_cccccccccccc';
  useSidebarUiStore.setState({ pinnedWorkspaceIds: [OLD] });
  useChatUiStore.getState().setComposerDraft(OLD, 'chat_9', 'draft');
  useUnreadChatsStore.setState({
    scopeReady: true,
    activities: { chat_9: { workspaceId: OLD, chatTitle: null, lastCompletedId: 'c9', lastCompletedAt: 1, lastReadId: null } },
  });
  let announce!: (moves: Array<{ from: string; to: string }>) => void;
  let answerHistory!: (moves: Array<{ from: string; to: string }>) => void;

  installWorkspaceMoveReplay({
    onWorkspacesMoved: (callback) => { announce = callback; return () => {}; },
    listWorkspaceMoves: () => new Promise((resolve) => { answerHistory = resolve; }),
  });
  announce([{ from: NEW, to: C }]); // B -> C arrives first
  answerHistory([{ from: OLD, to: NEW }]); // then the kept A -> B
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(useSidebarUiStore.getState().pinnedWorkspaceIds, [C]);
  assert.equal(useChatUiStore.getState().getComposerDraft(C, 'chat_9'), 'draft');
  assert.equal(useUnreadChatsStore.getState().activities.chat_9.workspaceId, C);
});

test('open chat panes and their tool panels follow a move instead of closing', async () => {
  const updates: Array<[string, unknown]> = [];
  const panel = (id: string, workspaceId: string) => ({
    params: { paneId: id, workspaceId, chatId: 'chat_1' } as Record<string, unknown>,
    api: { updateParameters: (params: Record<string, unknown>) => { updates.push([id, params]); Object.assign(panel_[id].params, params); } },
  });
  const panel_: Record<string, ReturnType<typeof panel>> = {
    left: panel('left', OLD),
    right: panel('right', 'ws_cccccccccccc'),
    git: panel('git', OLD),
  };
  const rootDock = { panels: [panel_.left, panel_.right] };
  const toolDock = { panels: [panel_.git] };

  assert.equal(moveDockPanelsToWorkspace(OLD, NEW, [rootDock, toolDock]), 2);
  assert.deepEqual(updates, [['left', { workspaceId: NEW }], ['git', { workspaceId: NEW }]]);
  assert.equal(panel_.right.params.workspaceId, 'ws_cccccccccccc');

  // Wired as a handler, it runs with the other stores, before any Space change is applied.
  const handled: string[] = [];
  const { carryWorkspaceMovesNow } = await import('../src/renderer/src/lib/workspace-moves.ts');
  carryWorkspaceMovesNow([{ from: OLD, to: NEW }], [(from, to) => handled.push(`${from}->${to}`)]);
  assert.deepEqual(handled, [`${OLD}->${NEW}`]);
});

