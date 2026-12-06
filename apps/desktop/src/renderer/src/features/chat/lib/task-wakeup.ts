import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import type { RuntimeEventMetadata } from 'cairnly-runtime-bindings/types';

export function isTaskNotification(message: Pick<StructuredMessage, 'role' | 'metadata'>): boolean {
  const event = message.metadata?.runtime_event as RuntimeEventMetadata | undefined;
  return message.role === 'status' && event?.kind === 'task_notification';
}

/** Older transcripts have readable updates but no captured task references. */
export function wakeupUpdateSummaries(messages: readonly StructuredMessage[]): Map<string, readonly string[]> {
  const result = new Map<string, readonly string[]>();
  let updates: string[] | null = null;
  for (const message of messages) {
    const event = message.metadata?.runtime_event as RuntimeEventMetadata | undefined;
    if (message.role === 'status' && event?.kind === 'steering_wakeup') {
      updates = [];
      result.set(message.id, updates);
    } else if (message.role !== 'status') {
      updates = null;
    } else if (updates && event?.kind === 'task_notification') {
      updates.push(message.content);
    }
  }
  return result;
}

/**
 * The persisted prompt that started the latest turn, when regenerating it is
 * safe. Regenerate rewinds to that prompt and discards everything after it.
 * Automatic wake-up turns and delivered steering (task updates or steered
 * messages) are already marked delivered, so nothing would re-queue them.
 */
export function regenerableUserMessageId(messages: readonly StructuredMessage[]): string | null {
  let sawAssistant = false;
  let turnUserMessageId: string | null | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.metadata?.steering) return null;
    if (message.role === 'status' && message.metadata?.runtime_event) return null;
    if (message.role === 'assistant' && !sawAssistant) {
      sawAssistant = true;
      turnUserMessageId = message.turnUserMessageId;
    }
    if (turnUserMessageId && message.continuedBy === turnUserMessageId) {
      // The durable history links a hidden Continue prompt to this visible turn.
      turnUserMessageId = undefined;
    }
    // Never send a renderer-only optimistic id such as `user-1` to the runtime.
    if (message.role === 'user') {
      // A joined stream can commit before its prompt arrives in history.
      // Wait for that prompt instead of rewinding an earlier user turn.
      if (turnUserMessageId !== undefined && message.messageId !== turnUserMessageId) return null;
      return message.messageId ?? null;
    }
  }
  return null;
}
