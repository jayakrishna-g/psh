type ChatNotificationEventBase = {
  id: string;
  occurredAt: number;
  workspaceId: string | null;
  chatId: string;
  chatTitle: string | null;
  /** Extra context for the notification body — e.g. a scheduled task's
   *  schedule, duration and next run, or the error that failed it. */
  detail?: string;
};

export type TurnCompletedNotificationEvent = ChatNotificationEventBase & {
  type: 'turn.completed';
  /** Marks the chat unread without a desktop notification (Space Assistant's fyi). */
  quiet?: boolean;
};

export type ApprovalRequiredNotificationEvent = ChatNotificationEventBase & {
  type: 'approval.required';
};

export type SchedulerRunCompletedNotificationEvent = ChatNotificationEventBase & {
  type: 'scheduler.run.completed';
  /** The same three the runtime emits (`schemas/scheduler_events.py`).
   *  `interrupted` is a run the host cut short by sleeping: not finished,
   *  and not failed either -- nothing went wrong, it just never got to the
   *  end. Folding it into either of the others tells the user something
   *  untrue about their task. */
  outcome: 'success' | 'error' | 'interrupted';
};

/** Optional detail line for the native notification body — the task's
 *  schedule, duration and next run, or the error that failed it. Falls back
 *  to the chat title when absent. */
export type NotificationDetailLine = string;

/**
 * A scheduled task changed state outside a run (scheduled, paused, deleted).
 * These have no chat to open, so they route to the Scheduled Tasks page —
 * the one notification category that is not chat-anchored.
 */
export type SchedulerTaskNotificationEvent = {
  type: 'scheduler.task';
  id: string;
  occurredAt: number;
  workspaceId: string | null;
  /** Always null here; kept so the shared shape stays uniform. */
  chatId: null;
  chatTitle: string | null;
  detail?: string;
  kind: 'scheduled' | 'cancelled';
};

export type NotificationEvent =
  | TurnCompletedNotificationEvent
  | ApprovalRequiredNotificationEvent
  | SchedulerRunCompletedNotificationEvent
  | SchedulerTaskNotificationEvent;

export type NativeNotificationRequest = {
  event: NotificationEvent;
  title: string;
  untitledChatTitle: string;
  /** Overrides the body, which otherwise shows the chat title alone. */
  body?: NotificationDetailLine;
};

const EVENT_ID_MAX_LENGTH = 512;
const WORKSPACE_ID_MAX_LENGTH = 512;
const CHAT_ID_MAX_LENGTH = 512;
const CHAT_TITLE_MAX_LENGTH = 2_000;
const NOTIFICATION_COPY_MAX_LENGTH = 200;
/** Bodies carry a detail line (schedule, duration, error) so allow more. */
const NOTIFICATION_BODY_MAX_LENGTH = 400;

function isBoundedNonEmptyString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string'
    && value.length <= maxLength
    && value.trim().length > 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isChatNotificationEventBase(
  value: unknown,
): value is ChatNotificationEventBase & { type: unknown } {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ChatNotificationEventBase>;
  return isNonEmptyString(candidate.id)
    && typeof candidate.occurredAt === 'number'
    && Number.isFinite(candidate.occurredAt)
    && (candidate.workspaceId === null || isNonEmptyString(candidate.workspaceId))
    && isNonEmptyString(candidate.chatId)
    && (candidate.chatTitle === null || typeof candidate.chatTitle === 'string');
}

export function isTurnCompletedNotificationEvent(
  value: unknown,
): value is TurnCompletedNotificationEvent {
  return isChatNotificationEventBase(value)
    && (value as { type?: unknown }).type === 'turn.completed';
}

export function isApprovalRequiredNotificationEvent(
  value: unknown,
): value is ApprovalRequiredNotificationEvent {
  return isChatNotificationEventBase(value)
    && (value as { type?: unknown }).type === 'approval.required';
}

export function isSchedulerRunCompletedNotificationEvent(
  value: unknown,
): value is SchedulerRunCompletedNotificationEvent {
  if (!isChatNotificationEventBase(value)) return false;
  const candidate = value as { type?: unknown; outcome?: unknown };
  return candidate.type === 'scheduler.run.completed'
    && (candidate.outcome === 'success'
      || candidate.outcome === 'error'
      || candidate.outcome === 'interrupted');
}

export function isSchedulerTaskNotificationEvent(
  value: unknown,
): value is SchedulerTaskNotificationEvent {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<SchedulerTaskNotificationEvent>;
  return candidate.type === 'scheduler.task'
    && isNonEmptyString(candidate.id)
    && typeof candidate.occurredAt === 'number'
    && Number.isFinite(candidate.occurredAt)
    && (candidate.workspaceId === null || isNonEmptyString(candidate.workspaceId))
    // No chat to anchor to — this category routes to the task list.
    && candidate.chatId === null
    && (candidate.chatTitle === null || typeof candidate.chatTitle === 'string')
    && (candidate.kind === 'scheduled' || candidate.kind === 'cancelled');
}

export function isNotificationEvent(value: unknown): value is NotificationEvent {
  return isTurnCompletedNotificationEvent(value)
    || isApprovalRequiredNotificationEvent(value)
    || isSchedulerRunCompletedNotificationEvent(value)
    || isSchedulerTaskNotificationEvent(value);
}

export function isNativeNotificationRequest(
  value: unknown,
): value is NativeNotificationRequest {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<NativeNotificationRequest>;
  if (!candidate.event || typeof candidate.event !== 'object') return false;
  const event = candidate.event as Partial<NotificationEvent>;
  return isBoundedNonEmptyString(event.id, EVENT_ID_MAX_LENGTH)
    && (event.workspaceId === null
      || isBoundedNonEmptyString(event.workspaceId, WORKSPACE_ID_MAX_LENGTH))
    // Task-lifecycle notifications carry no chat; every other category must.
    && (event.chatId === null || isBoundedNonEmptyString(event.chatId, CHAT_ID_MAX_LENGTH))
    && (event.chatTitle === null
      || (typeof event.chatTitle === 'string' && event.chatTitle.length <= CHAT_TITLE_MAX_LENGTH))
    && isNotificationEvent(event)
    && isBoundedNonEmptyString(candidate.title, NOTIFICATION_COPY_MAX_LENGTH)
    && isBoundedNonEmptyString(candidate.untitledChatTitle, NOTIFICATION_COPY_MAX_LENGTH)
    // Optional, but when present it must be bounded like the other copy.
    && (candidate.body === undefined
      || isBoundedNonEmptyString(candidate.body, NOTIFICATION_BODY_MAX_LENGTH));
}
