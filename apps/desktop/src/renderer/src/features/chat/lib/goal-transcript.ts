/**
 * How a goal run reads in the transcript.
 *
 * Two kinds of row, both written by the runtime. When a round ends, its verdict
 * (or a retry, a deferral, a failure) is a divider across the transcript. When
 * the next round starts, the instruction it was given is a bubble on the
 * user's side -- it does what a message from the user would, but the runtime
 * sent it, so it is not one of theirs and carries none of their actions.
 *
 * Pure, with the strings injected, so the wording can be tested without React.
 */

import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import type { GoalRoundMetadata, RuntimeEventMetadata } from 'cairnly-runtime-bindings/types';

export type GoalTranscriptStrings = {
  continuing: (round: number) => string;
  wrappingUp: (round: number) => string;
  notMetPaused: (round: number) => string;
  met: (round: number) => string;
  impossible: (round: number) => string;
  deferred: (round: number) => string;
  retrying: (waitSeconds: number, attempt: number, maxAttempts: number) => string;
  failedPause: (reason: string) => string;
  failedClear: (reason: string) => string;
  /** The muted word that marks a round as goal mode's, not the user's. */
  label: string;
  roundTitle: (round: number) => string;
  checkInTitle: string;
  resumeTitle: string;
  handover: string;
  retry: string;
  checkIn: string;
  resume: string;
};

/** English, for tests and as the fallback when no translator is supplied. */
export const DEFAULT_GOAL_TRANSCRIPT_STRINGS: GoalTranscriptStrings = {
  continuing: (round) => `Round ${round} · Goal not met, continuing`,
  wrappingUp: (round) => `Round ${round} · Limit reached, wrapping up`,
  notMetPaused: (round) => `Round ${round} · Goal not met, paused`,
  met: (round) => `Round ${round} · Goal met`,
  impossible: (round) => `Round ${round} · Goal can't be met`,
  deferred: (round) => `Round ${round} · Waiting for background work`,
  retrying: (wait, attempt, max) => `Turn failed · retrying in ${wait}s (${attempt}/${max})`,
  failedPause: (reason) => `Goal paused: ${reason}`,
  failedClear: (reason) => `Goal cleared: ${reason}`,
  label: 'Goal',
  roundTitle: (round) => `Round ${round}`,
  checkInTitle: 'Check-in',
  resumeTitle: 'Resumed',
  handover: 'Write a handover of where the work stands',
  retry: 'Retry after an error',
  checkIn: 'Check on the background work',
  resume: 'Carry on toward the goal',
};

/** Which accent the divider's icon takes. */
export type GoalDividerTone = 'progress' | 'met' | 'blocked' | 'stopped';

export type GoalDivider = {
  label: string;
  tone: GoalDividerTone;
  /** The evaluator's reason, or the failure's, for a tooltip; may be empty. */
  reason: string;
};

type Row = Pick<StructuredMessage, 'role' | 'content' | 'metadata'>;

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/**
 * The divider for a goal verdict or notice row, or null when the row is not
 * one. A row whose fields this build does not recognise keeps the runtime's
 * own label (`content`), so a newer runtime never renders as a blank line.
 */
export function goalDivider(
  message: Row,
  strings: GoalTranscriptStrings = DEFAULT_GOAL_TRANSCRIPT_STRINGS,
): GoalDivider | null {
  if (message.role !== 'status') return null;
  const meta = message.metadata ?? {};
  const kind = meta.kind;
  if (kind !== 'goal_verdict' && kind !== 'goal_notice') return null;
  const reason = text(meta.reason);
  const fallback: GoalDivider = { label: text(message.content), tone: 'progress', reason };

  if (kind === 'goal_verdict') {
    const round = count(meta.round);
    if (round === null) return fallback;
    if (meta.verdict === 'met') return { label: strings.met(round), tone: 'met', reason };
    if (meta.verdict === 'impossible') return { label: strings.impossible(round), tone: 'blocked', reason };
    if (meta.verdict !== 'not_yet') return fallback;
    if (meta.continuing === true) {
      return meta.phase === 'paused'
        ? { label: strings.wrappingUp(round), tone: 'stopped', reason }
        : { label: strings.continuing(round), tone: 'progress', reason };
    }
    return { label: strings.notMetPaused(round), tone: 'stopped', reason };
  }

  if (meta.event === 'deferred') {
    const round = count(meta.round);
    return round === null ? fallback : { label: strings.deferred(round), tone: 'progress', reason };
  }
  if (meta.event === 'retry') {
    const wait = count(meta.wait_seconds);
    const attempt = count(meta.attempt);
    const max = count(meta.max_attempts);
    if (wait === null || attempt === null || max === null) return fallback;
    return { label: strings.retrying(wait, attempt, max), tone: 'stopped', reason };
  }
  if (meta.event === 'failed' && reason) {
    return meta.action === 'clear'
      ? { label: strings.failedClear(reason), tone: 'blocked', reason }
      : meta.action === 'pause'
        ? { label: strings.failedPause(reason), tone: 'stopped', reason }
        : fallback;
  }
  return fallback;
}

/** The goal-mode runtime event on a status row, when the row is a goal round. */
export function goalRoundEvent(message: Row): RuntimeEventMetadata | null {
  if (message.role !== 'status') return null;
  const event = message.metadata?.runtime_event as RuntimeEventMetadata | undefined;
  return event?.kind === 'goal' ? event : null;
}

/** What the round bubble shows: a title beside the muted label, and the body. */
export type GoalRoundContent = {
  /** "Round 19", "Check-in", "Resumed"; empty when the row has no structure. */
  title: string;
  /** The instruction the runtime gave that turn. */
  body: string;
};

/**
 * What the round bubble says: which round, and the instruction the runtime
 * gave it. A row from before the structured `goal` field keeps its summary.
 */
export function goalRoundContent(
  event: RuntimeEventMetadata,
  strings: GoalTranscriptStrings = DEFAULT_GOAL_TRANSCRIPT_STRINGS,
): GoalRoundContent {
  const goal: GoalRoundMetadata | null | undefined = event.goal;
  const round = count(goal?.round);
  const instruction = text(goal?.instruction);
  const summary = { title: '', body: text(event.summary) };
  if (!goal) return summary;
  const roundTitle = round !== null ? strings.roundTitle(round) : '';
  switch (goal.step) {
    case 'continue':
      return instruction ? { title: roundTitle, body: instruction } : summary;
    case 'handover':
      return { title: roundTitle, body: strings.handover };
    case 'retry':
      return { title: roundTitle, body: strings.retry };
    case 'check_in':
      return { title: strings.checkInTitle, body: strings.checkIn };
    case 'resume':
      return { title: strings.resumeTitle, body: instruction || strings.resume };
    default:
      return summary;
  }
}
