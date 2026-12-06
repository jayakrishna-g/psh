import type {
  ChatStreamState,
  PendingInteraction,
} from 'cairnly-runtime-bindings/stream-manager';

import { isManagerChat } from '@shared/chat-route';
import { useUnreadChatsStore } from '@/state/unread-chats-store';
import { chatStreamKey } from '@/features/chat/state/chat-stream-store';
import { managerTurnDelivery } from '@/features/manager/manager-turns';

import { notificationBus, type NotificationBus } from './notification-bus';

type TrackedTurn = {
  streamId: string | null;
  turnId: string;
  workspaceId: string | null;
  chatTitle: string | null;
  pending: PendingInteraction | null;
  pendingIdentity: string | null;
  approvalSequence: number;
};

type TurnNotificationProducerOptions = {
  bus: NotificationBus;
  hasCompletion: (chatId: string, completionId: string) => boolean;
  now?: () => number;
};

function isActiveTurn(state: ChatStreamState): boolean {
  return state.status === 'submitted'
    || state.status === 'streaming'
    || (Boolean(state.activeStreamId) && state.status !== 'done' && state.status !== 'error');
}

function pendingIdentity(pending: PendingInteraction): string | null {
  if (pending.request_id) return pending.request_id;
  const toolCallId = pending.tool_calls?.[0]?.tool_call_id;
  return toolCallId || null;
}

function latestAssistantMessage(
  state: ChatStreamState,
): ChatStreamState['messages'][number] | undefined {
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const message = state.messages[index];
    if (message?.role === 'assistant') return message;
  }
  return undefined;
}

export class TurnNotificationProducer {
  private readonly trackedTurns = new Map<string, TrackedTurn>();
  private readonly now: () => number;
  private turnSequence = 0;

  constructor(private readonly options: TurnNotificationProducerOptions) {
    this.now = options.now ?? Date.now;
  }

  observe(workspaceId: string, chatId: string, state: ChatStreamState): void {
    const key = chatStreamKey(workspaceId, chatId);
    if (isActiveTurn(state)) {
      const tracked = this.trackedTurns.get(key);
      if (tracked) {
        this.updateTrackedTurn(tracked, state);
        this.observePendingApproval(chatId, tracked, state.pendingDeferred ?? null);
        return;
      }

      this.armTurn(workspaceId, chatId, state);
      return;
    }

    const tracked = this.trackedTurns.get(key);
    if (!tracked) return;
    this.trackedTurns.delete(key);

    if (state.status !== 'done') return;

    const assistant = latestAssistantMessage(state);
    const id = assistant?.messageId?.trim()
      || assistant?.id?.trim()
      || tracked.streamId
      || tracked.turnId;
    if (this.options.hasCompletion(chatId, id)) return;
    // Space Assistant's background work that published nothing stays silent.
    const delivery = isManagerChat(chatId) ? managerTurnDelivery(state.messages) : { kind: 'reply' as const };
    if (delivery.kind === 'silent') return;

    this.options.bus.publish({
      type: 'turn.completed',
      id,
      occurredAt: this.now(),
      workspaceId: state.chat?.workspace_id ?? tracked.workspaceId,
      chatId,
      chatTitle: state.chat?.title ?? tracked.chatTitle,
      ...(delivery.kind === 'fyi' ? { quiet: true } : {}),
      ...(delivery.kind === 'needs_you' || delivery.kind === 'fyi' ? { detail: delivery.body } : {}),
    });
  }

  reset(): void {
    this.trackedTurns.clear();
  }

  private armTurn(workspaceId: string, chatId: string, state: ChatStreamState): void {
    const stateWorkspaceId = state.chat?.workspace_id ?? workspaceId;
    const pending = state.pendingDeferred?.kind === 'approval'
      ? state.pendingDeferred
      : null;
    this.turnSequence += 1;
    this.trackedTurns.set(chatStreamKey(workspaceId, chatId), {
      streamId: state.activeStreamId ?? null,
      turnId: `${chatId}:turn:${this.turnSequence}`,
      workspaceId: stateWorkspaceId,
      chatTitle: state.chat?.title ?? null,
      // A request present on the first observed snapshot came from hydration.
      pending,
      pendingIdentity: pending ? pendingIdentity(pending) : null,
      approvalSequence: 0,
    });
  }

  private updateTrackedTurn(tracked: TrackedTurn, state: ChatStreamState): void {
    if (state.activeStreamId != null && state.activeStreamId !== tracked.streamId) {
      tracked.streamId = state.activeStreamId;
    }
    if (state.chat?.workspace_id != null && state.chat.workspace_id !== tracked.workspaceId) {
      tracked.workspaceId = state.chat.workspace_id;
    }
    if (state.chat?.title != null && state.chat.title !== tracked.chatTitle) {
      tracked.chatTitle = state.chat.title;
    }
  }

  private observePendingApproval(
    chatId: string,
    tracked: TrackedTurn,
    pending: PendingInteraction | null,
  ): void {
    if (!pending || pending.kind !== 'approval') {
      tracked.pending = null;
      tracked.pendingIdentity = null;
      return;
    }

    const identity = pendingIdentity(pending);
    const unchanged = tracked.pending !== null
      && (identity !== null
        ? identity === tracked.pendingIdentity
        : pending === tracked.pending);
    if (unchanged) return;

    tracked.pending = pending;
    tracked.pendingIdentity = identity;
    tracked.approvalSequence += 1;

    this.options.bus.publish({
      type: 'approval.required',
      id: identity ?? `${tracked.turnId}:approval:${tracked.approvalSequence}`,
      occurredAt: this.now(),
      workspaceId: tracked.workspaceId,
      chatId,
      chatTitle: tracked.chatTitle,
    });
  }
}

export const turnNotificationProducer = new TurnNotificationProducer({
  bus: notificationBus,
  hasCompletion: (chatId, completionId) =>
    useUnreadChatsStore.getState().hasCompletion(chatId, completionId),
});
