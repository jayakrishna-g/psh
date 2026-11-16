import type { PetNotifications, PetStreamActivity } from '../../../../shared/desktop-pet-types';
import { isManagerChat } from '../../../../shared/chat-route';
import type { useChatStreamStore } from '../chat/state/chat-stream-store';
import { resolveChatNotificationCategory } from '../notifications/notification-ui-state';
import { listUnreadChatActivities, type ChatActivity } from '../../state/unread-chats-store';

type ActivitySource = Pick<ReturnType<typeof useChatStreamStore.getState>,
  'chatsById' | 'pendingDeferredByChatId' | 'planReviewStateByChatId' | 'activeStreamingChatIds'>;

export function projectPetStreamActivity(invocation: { workspaceId: string; invocationId: string }, state: ActivitySource,
  workspaces: readonly { id: string; label: string; is_projectless?: boolean }[] = []): PetStreamActivity {
  // Input-needed/running chats must not fall off the bounded IPC payload when
  // this renderer has retained a long history of already-joined chats.
  const observedChatKeys = [...new Set([
    ...Object.keys(state.pendingDeferredByChatId),
    ...Object.keys(state.planReviewStateByChatId).filter((key) => state.planReviewStateByChatId[key]),
    ...state.activeStreamingChatIds,
    ...Object.keys(state.chatsById),
  ])].filter((key) => {
    const [workspaceId, chatId, extra] = key.split('\u001f');
    return workspaceId === invocation.workspaceId && Boolean(chatId?.trim()) && chatId.length <= 512 && extra === undefined;
  }).slice(0, 500);
  const observed = new Set(observedChatKeys);
  return {
    invocationId: invocation.invocationId,
    observedChatKeys,
    workingChatKeys: [...state.activeStreamingChatIds].filter((key) => observed.has(key)),
    waiting: projectPetNotifications({}, state, workspaces).waiting
      .filter((row) => observed.has(`${row.workspaceId}\u001f${row.chatId}`)),
  };
}

/** Live streams include deferred approvals; count only tasks that can keep working. */
/** Chats with a background shell still running, which the Runtime counts as running too. */
export function projectPetBackgroundChatKeys(tasksByChatId: Readonly<Record<string, readonly { running: boolean }[]>>): string[] {
  return Object.keys(tasksByChatId).filter((key) => tasksByChatId[key].some((task) => task.running));
}

export function projectPetWorkingChatKeys(keys: Iterable<string>, waiting: PetNotifications['waiting']): string[] {
  const running = new Set(keys);
  for (const row of waiting) running.delete(`${row.workspaceId}\u001f${row.chatId}`);
  return [...running];
}

/** The sidebar owns the priority rules; the companion is another projection. */
export function projectPetNotifications(activities: Record<string, ChatActivity>, state: ActivitySource,
  workspaces: readonly { id: string; label: string; is_projectless?: boolean }[] = []): PetNotifications {
  const unread = listUnreadChatActivities(activities);
  const rows = new Map(unread.filter((row) => row.workspaceId).map((row) => [`${row.workspaceId}\u001f${row.chatId}`, row]));
  const keys = new Set([...Object.keys(state.pendingDeferredByChatId), ...Object.keys(state.planReviewStateByChatId)]);
  for (const key of keys) {
    const separator = key.indexOf('\u001f');
    if (separator < 1) continue;
    const workspaceId = key.slice(0, separator), chatId = key.slice(separator + 1);
    if (!chatId) continue;
    rows.set(key, { workspaceId, chatId, title: state.chatsById[key]?.title ?? activities[chatId]?.chatTitle ?? null });
  }
  const result: PetNotifications = { unread: [], waiting: [] };
  for (const [key, activityRow] of rows) {
    const workspace = workspaces.find((item) => item.id === activityRow.workspaceId);
    const managerChat = isManagerChat(activityRow.chatId);
    const legacyTitle = ['Manager Thread', 'Coordinator', 'Space Coordinator'].includes(activityRow.title ?? '');
    const row = { ...activityRow, title: managerChat && legacyTitle ? 'Space Assistant' : activityRow.title,
      workspaceLabel: managerChat ? 'Space Assistant' : workspace?.is_projectless ? null : workspace?.label };
    const pending = state.pendingDeferredByChatId[key];
    const category = resolveChatNotificationCategory({
      needsApproval: pending?.kind === 'approval' || pending?.kind === 'elicitation',
      isStreaming: state.activeStreamingChatIds.has(key),
      planReady: state.planReviewStateByChatId[key] === true,
      hasUnreadCompletion: unread.some((item) => item.chatId === row.chatId && item.workspaceId === row.workspaceId),
      isFocused: false,
    });
    if (category === 'approval.required' || category === 'plan.ready') {
      const call = pending?.tool_calls?.[0];
      const question = pending?.payload?.message;
      result.waiting.push({ ...row,
        reason: category === 'plan.ready' ? 'plan' : pending?.kind === 'elicitation' ? 'input' : 'approval',
        detail: (call?.reason?.trim() || call?.tool_name || (typeof question === 'string' ? question : '')).slice(0, 2000),
      });
    } else if (category === 'turn.completed') result.unread.push({ ...row, reason: 'completed', completedAt: activities[row.chatId]?.lastCompletedAt });
  }
  return result;
}
