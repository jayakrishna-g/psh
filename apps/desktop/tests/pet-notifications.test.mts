import assert from 'node:assert/strict';
import test from 'node:test';
import { projectPetBackgroundChatKeys, projectPetNotifications, projectPetStreamActivity, projectPetWorkingChatKeys } from '../src/renderer/src/features/desktop-pet/pet-notifications.ts';
import { mergePetRuntimeActivity, mergePetStreamActivity } from '../src/shared/pet-activity.ts';

test('fresh renderer streams override slower Runtime observations while preserving unjoined background tasks', () => {
  const main = { working: false, completedTurn: 1, observedChatKeys: ['w\u001fdone'], workingChatKeys: [],
    notifications: { unread: [{ workspaceId: 'w', chatId: 'done', title: 'Finished' }], waiting: [] } };
  const input = { workspaceId: 'other', chatId: 'input', title: 'Needs input' };
  const result = mergePetRuntimeActivity(main, {
    running: [{ workspaceId: 'w', chatId: 'done', title: 'Old' }, { workspaceId: 'other', chatId: 'running', title: 'Background' }, input],
    waitingForInput: [input],
  });
  assert.deepEqual(result.workingChatKeys, ['other\u001frunning']);
  assert.deepEqual(result.notifications?.waiting, [input]);
  assert.deepEqual(result.notifications?.unread, main.notifications.unread);
  assert.equal(result.unreadCount, 2);
  assert.equal(result.completedTurn, 1);
});

test('a chat running only background shells counts the same with the main window open or closed', () => {
  // The Runtime counts a chat as running while its background shells run.
  const runtime = { running: [{ workspaceId: 'w', chatId: 'build', title: 'Build' }], waitingForInput: [] };
  const tasks = { 'w\u001fbuild': [{ running: false }, { running: true }], 'w\u001fdone': [{ running: false }] };
  assert.deepEqual(projectPetBackgroundChatKeys(tasks), ['w\u001fbuild']);
  const open = mergePetRuntimeActivity({ working: true, completedTurn: 0, observedChatKeys: ['w\u001fbuild', 'w\u001fdone'],
    workingChatKeys: projectPetWorkingChatKeys(projectPetBackgroundChatKeys(tasks), []) }, runtime);
  const closed = mergePetRuntimeActivity({ working: false, completedTurn: 0, observedChatKeys: [], workingChatKeys: [] }, runtime);
  assert.deepEqual(open.workingChatKeys, ['w\u001fbuild']);
  assert.deepEqual(open.workingChatKeys, closed.workingChatKeys);
});

test('Pet-only input requests appear in the same bell projection without duplicating Desktop notifications', () => {
  const main = {
    working: true, workingChatKeys: ['project\u001fbusy', 'pet\u001finput'], completedTurn: 3,
    notifications: {
      unread: [{ workspaceId: 'pet', chatId: 'input', title: 'Old response' }, { workspaceId: 'project', chatId: 'done', title: 'Done' }],
      waiting: [{ workspaceId: 'project', chatId: 'review', title: 'Review this' }],
    },
  };
  const local = {
    observedChatKeys: ['pet\u001finput'], workingChatKeys: ['pet\u001finput'],
    waiting: [{ workspaceId: 'pet', chatId: 'input', title: 'Choose a folder', workspaceLabel: null, reason: 'input' as const, detail: 'Which folder?' }],
  };
  const result = mergePetStreamActivity(main, local);
  assert.deepEqual(result.notifications?.waiting, [...main.notifications.waiting, ...local.waiting]);
  assert.deepEqual(result.notifications?.unread, [main.notifications.unread[1]]);
  assert.equal(result.unreadCount, 3);
  assert.deepEqual(result.workingChatKeys, ['project\u001fbusy']);
  assert.equal(result.working, true);
  assert.equal(result.completedTurn, 3);
  assert.equal(main.notifications.unread.length, 2, 'a projection must not mutate the Desktop source');
});

test('fresh Pet stream state clears stale waiting and working indicators only for the chats it observes', () => {
  const main = {
    working: true, completedTurn: 0,
    workingChatKeys: ['pet\u001fsame', 'project\u001fsame'],
    notifications: { unread: [], waiting: [
      { workspaceId: 'pet', chatId: 'same', title: 'Resolved' },
      { workspaceId: 'project', chatId: 'other', title: 'Still waiting' },
    ] },
  };
  const result = mergePetStreamActivity(main, { observedChatKeys: ['pet\u001fsame'], workingChatKeys: [], waiting: [] });
  assert.deepEqual(result.notifications?.waiting, [main.notifications.waiting[1]]);
  assert.deepEqual(result.workingChatKeys, ['project\u001fsame']);
  assert.equal(result.unreadCount, 1);
  const done = mergePetStreamActivity({ working: true, completedTurn: 0, workingChatKeys: ['pet\u001fsame'] },
    { observedChatKeys: ['pet\u001fsame'], workingChatKeys: [], waiting: [] });
  assert.equal(done.working, false);
  assert.deepEqual(done.workingChatKeys, []);
});

test('the same Pet waiting chat is counted once and uses its fresh question instead of Desktop details', () => {
  const main = { working: false, completedTurn: 0, notifications: { unread: [], waiting: [
    { workspaceId: 'pet', chatId: 'input', title: 'Old', detail: 'Old question' },
  ] } };
  const local = { observedChatKeys: ['pet\u001finput'], workingChatKeys: [], waiting: [
    { workspaceId: 'pet', chatId: 'input', title: 'New', detail: 'New question' },
  ] };
  const result = mergePetStreamActivity(main, local);
  assert.deepEqual(result.notifications?.waiting, local.waiting);
  assert.equal(result.unreadCount, 1);
  assert.equal(mergePetStreamActivity(main, null), main, 'no local stream keeps the existing Desktop projection');
});

test('local publication projects only the native Pet workspace, including No project labels', () => {
  const result = projectPetStreamActivity({ workspaceId: 'pet', invocationId: 'invocation' }, {
    chatsById: { 'pet\u001fdone': { title: 'Done' }, 'other\u001fdone': { title: 'Foreign' } },
    pendingDeferredByChatId: {
      'pet\u001finput': { kind: 'elicitation', payload: { message: 'Choose a folder' } },
      'other\u001finput': { kind: 'approval' },
    },
    planReviewStateByChatId: {}, activeStreamingChatIds: new Set(['pet\u001fworking', 'other\u001fworking']),
  } as any, [{ id: 'pet', label: 'Internal storage directory', is_projectless: true }]);
  assert.equal(result.invocationId, 'invocation');
  assert.deepEqual([...result.observedChatKeys].sort(), ['pet\u001fdone', 'pet\u001finput', 'pet\u001fworking'].sort());
  assert.deepEqual(result.workingChatKeys, ['pet\u001fworking']);
  assert.equal(result.waiting.length, 1);
  assert.equal(result.waiting[0].workspaceLabel, null);
  assert.equal(result.waiting[0].detail, 'Choose a folder');
});

test('large retained chat history never publishes more than the native activity limit', () => {
  const keys = Array.from({ length: 510 }, (_, i) => `pet\u001f${i}`);
  const result = projectPetStreamActivity({ workspaceId: 'pet', invocationId: 'invocation' }, {
    chatsById: Object.fromEntries(keys.map((key) => [key, { title: key }])),
    pendingDeferredByChatId: { [keys[509]]: { kind: 'approval' } },
    planReviewStateByChatId: {}, activeStreamingChatIds: new Set([keys[508]]),
  } as any);
  assert.ok(result.observedChatKeys.length <= 500);
  assert.ok(result.observedChatKeys.includes(keys[509]), 'input-needed tasks take priority over old history');
  assert.ok(result.observedChatKeys.includes(keys[508]), 'working tasks take priority over old history');
  assert.equal(result.waiting.length, 1);
  assert.deepEqual(result.workingChatKeys, [keys[508]]);
});

test('running task keys deduplicate Desktop/Pet chats and exclude input-waiting tasks', () => {
  const main = ['w\u001fshared', 'w\u001fapproval', 'other\u001fshared'];
  const pet = new Set(['w\u001fshared', 'pet\u001flocal', 'w\u001fapproval']);
  const waiting = [{ workspaceId: 'w', chatId: 'approval', title: 'Approve this' }];
  assert.deepEqual(projectPetWorkingChatKeys([...main, ...pet], waiting),
    ['w\u001fshared', 'other\u001fshared', 'pet\u001flocal']);
  assert.deepEqual(projectPetWorkingChatKeys([...main, ...pet], []),
    ['w\u001fshared', 'w\u001fapproval', 'other\u001fshared', 'pet\u001flocal']);
  assert.deepEqual(projectPetWorkingChatKeys(new Set(['w\u001fapproval']), waiting), []);
  assert.deepEqual(projectPetWorkingChatKeys([], []), []);
  assert.equal(pet.size, 3, 'projection must not mutate the live stream set');
});

test('notifications carry the owning project label, with explicit no-project and unknown states', () => {
  const state = { chatsById: {}, pendingDeferredByChatId: {}, planReviewStateByChatId: {}, activeStreamingChatIds: new Set<string>() };
  const activity = (workspaceId: string) => ({ workspaceId, chatTitle: 'Same title', lastCompletedId: 'turn', lastReadId: null, lastCompletedAt: 1 });
  const result = projectPetNotifications({ a: activity('w'), b: activity('pet'), c: activity('missing') }, state as any, [
    { id: 'w', label: 'Runtime hardening' }, { id: 'pet', label: 'Pet', is_projectless: true },
  ]);
  assert.equal(result.unread.find((row) => row.chatId === 'a')?.workspaceLabel, 'Runtime hardening');
  assert.equal(result.unread.find((row) => row.chatId === 'b')?.workspaceLabel, null);
  assert.equal(result.unread.find((row) => row.chatId === 'c')?.workspaceLabel, undefined);
});

test('bell uses sidebar priority: approval and plan first, unread only after a turn finishes', () => {
  const activity = (chatTitle: string) => ({ workspaceId: 'w', chatTitle, lastCompletedId: 'turn', lastReadId: null, lastCompletedAt: 1 });
  const state = {
    chatsById: { 'w\u001fapproval': { title: 'Approve this' }, 'w\u001fplan': { title: 'Review plan' } },
    pendingDeferredByChatId: { 'w\u001fapproval': { kind: 'approval' } },
    planReviewStateByChatId: { 'w\u001fplan': true },
    activeStreamingChatIds: new Set(['w\u001fworking']),
  };
  const result = projectPetNotifications({ approval: activity('Approve this'), done: activity('Finished'), working: activity('Busy'), read: { ...activity('Read'), lastReadId: 'turn' } }, state as any);
  assert.deepEqual(result.waiting.map((row) => row.chatId), ['approval', 'plan']);
  assert.deepEqual(result.unread.map((row) => row.chatId), ['done']);
  assert.equal(result.waiting[0].workspaceId, 'w');
  assert.equal(result.waiting[0].reason, 'approval');
  assert.equal(result.waiting[1].reason, 'plan');
  assert.equal(result.unread[0].completedAt, 1);
});

test('notification details use approval reasons and elicitation messages without executing or interpreting them', () => {
  const result = projectPetNotifications({}, {
    chatsById: {},
    pendingDeferredByChatId: {
      'w\u001fa': { kind: 'approval', tool_calls: [{ tool_name: 'shell', reason: 'Run the tests?' }] },
      'w\u001fb': { kind: 'elicitation', payload: { message: 'Which folder should I use?' } },
    },
    planReviewStateByChatId: {}, activeStreamingChatIds: new Set(),
  } as any);
  assert.deepEqual(result.waiting.map(({ reason, detail }) => ({ reason, detail })), [
    { reason: 'approval', detail: 'Run the tests?' },
    { reason: 'input', detail: 'Which folder should I use?' },
  ]);
});

test('Manager completions are labelled independently of the project catalog', () => {
  const chatId = 'manager_f85ac825d102b9f2d546';
  for (const [chatTitle, title] of [
    ['Manager Thread', 'Space Assistant'], ['Coordinator', 'Space Assistant'],
    ['Space Coordinator', 'Space Assistant'], ['Space Assistant', 'Space Assistant'], ['My work', 'My work'],
  ]) {
    const result = projectPetNotifications({ [chatId]: {
      workspaceId: 'internal-manager', chatTitle, lastCompletedId: 'turn',
      lastReadId: null, lastCompletedAt: 1,
    } }, { chatsById: {}, pendingDeferredByChatId: {}, planReviewStateByChatId: {}, activeStreamingChatIds: new Set() });
    assert.equal(result.unread[0].workspaceLabel, 'Space Assistant');
    assert.equal(result.unread[0].title, title);
  }
});
