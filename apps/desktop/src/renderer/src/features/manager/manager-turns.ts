import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import { isCoordinatorProgressMessage } from './coordinator-progress-message';
import { mostUrgentManagerMessage, type ManagerUserMessage } from './manager-message-data';

type TurnMessage = Pick<StructuredMessage, 'id' | 'role' | 'content' | 'contentParts' | 'metadata'>;

export type ManagerTurn = {
  assistantId: string;
  /** Started by a worker update or a progress check, not by the user. */
  background: boolean;
  /** The most urgent message the turn published; null when it stayed silent. */
  published: ManagerUserMessage | null;
};

/** A worker update the runtime delivered to Space Assistant. Steered into a
 *  running turn, it joins that turn instead of starting one. */
function workerUpdate(message: TurnMessage): { steered: boolean } | null {
  if (message.role !== 'status') return null;
  const event = message.metadata?.runtime_event as { kind?: unknown } | undefined;
  return event?.kind === 'manager_worker_feedback' ? { steered: Boolean(message.metadata?.steering) } : null;
}

function walkTurns(messages: readonly TurnMessage[]) {
  let background = false;
  let latest: ManagerTurn | null = null;
  const turns: ManagerTurn[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      background = isCoordinatorProgressMessage(message);
      latest = null;
    } else if (workerUpdate(message)?.steered === false) {
      background = true;
      latest = null;
    } else if (message.role === 'assistant') {
      latest = { assistantId: message.id, background, published: mostUrgentManagerMessage(message.contentParts ?? []) };
      turns.push(latest);
    }
  }
  return { turns, endsInBackground: background, latest };
}

/** Each assistant reply with who started its turn and what it published. */
export function managerTurns(messages: readonly TurnMessage[]): ManagerTurn[] {
  return walkTurns(messages).turns;
}

/** Whether the newest turn, running or not, is the Manager's own background work. */
export function endsInBackgroundTurn(messages: readonly TurnMessage[]): boolean {
  return walkTurns(messages).endsInBackground;
}

export type ManagerDelivery =
  | { kind: 'reply' }
  | { kind: 'silent' }
  | { kind: 'fyi' | 'needs_you'; body: string };

/**
 * How Space Assistant's newest finished turn reaches the user. A turn the user
 * started completes like any chat's. Background work reaches them only when it
 * published: needs_you as a notification carrying the message, fyi as unread.
 */
export function managerTurnDelivery(messages: readonly TurnMessage[]): ManagerDelivery {
  const { endsInBackground, latest } = walkTurns(messages);
  if (!endsInBackground) return { kind: 'reply' };
  const published = latest?.published;
  return published ? { kind: published.urgency, body: plainText(published.content) } : { kind: 'silent' };
}

/** A notification shows plain text: link labels without their targets, no emphasis marks. */
function plainText(markdown: string): string {
  const text = markdown
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}

/**
 * What Space Assistant keeps out of its conversation: the markers of worker
 * updates, and background turns that published nothing. A background turn
 * appears once it publishes a message.
 */
export function quietManagerMessageIds(messages: readonly TurnMessage[]): Set<string> {
  const hidden = new Set<string>();
  for (const message of messages) if (workerUpdate(message)) hidden.add(message.id);
  for (const turn of managerTurns(messages)) if (turn.background && !turn.published) hidden.add(turn.assistantId);
  return hidden;
}
