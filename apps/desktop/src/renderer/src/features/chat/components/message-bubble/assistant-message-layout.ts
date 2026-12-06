import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import type { TimelineItem } from 'cairnly-runtime-bindings/timeline';

export type IndexedTimelineItem = {
  item: TimelineItem;
  index: number;
};

export type CompletedAssistantLayout = {
  workItems: IndexedTimelineItem[];
  /** Pages the agent showed inline: part of the answer, above its final text. */
  shownItems: IndexedTimelineItem[];
  finalItem: IndexedTimelineItem | null;
  resultItems: IndexedTimelineItem[];
};

/**
 * The server id of the newest reply, until the user sends something after it:
 * the reply a suggested next prompt follows. Notices after the reply, such as
 * a compaction, keep it.
 */
export function latestReplyMessageId(messages: readonly StructuredMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user') return null;
    if (message.role === 'assistant') return message.messageId ?? null;
  }
  return null;
}

/**
 * How an assistant turn ended, from what the runtime recorded for it:
 * `stopped` by the user, `interrupted` by the app (it shut down or lost its
 * sign-in), `failed`, or `truncated` at the output limit.
 */
export type TurnOutcome = 'completed' | 'stopped' | 'interrupted' | 'failed' | 'truncated';

export function turnOutcome(
  finishReason: string | null | undefined,
  error?: string | null,
): TurnOutcome {
  if (finishReason === 'user_stopped') return 'stopped';
  if (finishReason === 'interrupted') return 'interrupted';
  if (finishReason === 'error' || error) return 'failed';
  if (finishReason === 'length') return 'truncated';
  return 'completed';
}

/**
 * The status row the stream adds for a failure, when the failed turn's own
 * message already carries that error (it says it on its outcome line).
 */
export function repeatsTurnError(
  message: StructuredMessage,
  previous: StructuredMessage | undefined,
): boolean {
  return message.role === 'status'
    && previous?.role === 'assistant'
    && Boolean(previous.error)
    && message.content === previous.error;
}

/**
 * The newest turn's assistant message, when the turn ended early and can go on
 * where it stopped (stopped, interrupted, or cut off): Resume continues it.
 */
export function latestResumableTurn(messages: readonly StructuredMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user') return null;
    if (message.role === 'assistant') {
      const outcome = turnOutcome(message.finishReason, message.error);
      return outcome === 'completed' || outcome === 'failed' ? null : message.id;
    }
  }
  return null;
}

/** The error the newest turn failed with, when it shows on that turn. */
export function latestTurnError(messages: readonly StructuredMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user') return null;
    if (message.role === 'assistant') return message.error ?? null;
  }
  return null;
}

export function hasToolCall(timeline: TimelineItem[]): boolean {
  return timeline.some(
    (item) =>
      item.kind === 'activity-group' &&
      item.steps.some((step) => step.kind === 'tool-call'),
  );
}

/**
 * The React key of a timeline item, the same while the turn streams and once
 * it has ended, so an item that stays visible keeps its mount (and a shown
 * page its loaded frame) through completion.
 */
export function timelineItemKey(item: TimelineItem, index: number): string {
  switch (item.kind) {
    case 'text':
      return `text-${index}`;
    case 'activity-group':
      return `activity-${index}`;
    case 'elicitation':
      return `elicit-${item.part.id}`;
    case 'tool-result-orphan':
      return `orphan-${item.part.id}`;
    case 'inline-html':
      return `html-${item.callId}`;
    default:
      return `${item.kind}-${index}`;
  }
}

/**
 * Keep the final non-empty text response, pages shown inline, and published
 * Scratchpad results visible. Fold the remaining timeline into the completed-work disclosure.
 *
 * A turn that did not finish has no answer to lift out — its last text is
 * wherever the work stopped ("Now let me run the tests…") — so everything
 * stays in order as work. A failed turn also drops text that only repeats its
 * error: the runtime saves the error as the reply when nothing else was said.
 */
export function partitionCompletedTimeline(
  timeline: TimelineItem[],
  outcome: TurnOutcome = 'completed',
  error: string | null = null,
): CompletedAssistantLayout {
  const finalIndex = outcome === 'completed' ? lastTextIndex(timeline) : -1;
  const echoedError = outcome === 'failed' ? error?.trim() : undefined;
  const repeatsError = (item: TimelineItem) =>
    Boolean(echoedError) && item.kind === 'text' && item.content.trim() === echoedError;
  return {
    workItems: timeline.flatMap((item, index) =>
      index === finalIndex || item.kind === 'scratch-ref' || item.kind === 'inline-html' || repeatsError(item)
        ? []
        : [{ item, index }],
    ),
    shownItems: timeline.flatMap((item, index) => (item.kind === 'inline-html' ? [{ item, index }] : [])),
    finalItem: finalIndex === -1 ? null : { item: timeline[finalIndex], index: finalIndex },
    resultItems: timeline.flatMap((item, index) =>
      item.kind === 'scratch-ref' ? [{ item, index }] : [],
    ),
  };
}

/** Index of the last text item with something in it, or -1. */
function lastTextIndex(timeline: TimelineItem[]): number {
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const item = timeline[index];
    if (item.kind === 'text' && item.content.trim()) return index;
  }
  return -1;
}

/**
 * Persisted assistant timestamps are written when the turn finishes. Pair
 * them with the nearest preceding user timestamp so durations survive reloads.
 * A resumed turn leaves out the time it spent stopped.
 */
export function buildAssistantWorkDurations(
  messages: readonly StructuredMessage[],
): Map<string, number> {
  const durations = new Map<string, number>();
  let latestUserStartedAt: number | null = null;

  for (const message of messages) {
    const timestamp = message.createdAt ? Date.parse(message.createdAt) : NaN;
    if (message.role === 'user') {
      latestUserStartedAt = Number.isFinite(timestamp) ? timestamp : null;
      continue;
    }

    if (
      message.role === 'assistant' &&
      latestUserStartedAt !== null &&
      Number.isFinite(timestamp) &&
      timestamp >= latestUserStartedAt
    ) {
      durations.set(message.id, Math.max(0, timestamp - latestUserStartedAt - (message.pausedMs ?? 0)));
    }
  }

  return durations;
}

export function formatWorkDuration(durationMs: number): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}
