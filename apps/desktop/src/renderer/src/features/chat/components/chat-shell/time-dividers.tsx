import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';

/**
 * Quiet time after which the user counts as away. The runtime tells the model
 * the time at the same moments (history_codec.AWAY_SECONDS), so the chat shows
 * what the agent knows.
 */
export const AWAY_MS = 30 * 60 * 1000;

/** A label above a user message: the day it starts, or the time after a gap. */
export type TimeDivider = { kind: 'day' | 'time'; at: number };

function sameDay(a: number, b: number): boolean {
  const left = new Date(a);
  const right = new Date(b);
  return left.getFullYear() === right.getFullYear()
    && left.getMonth() === right.getMonth()
    && left.getDate() === right.getDate();
}

/**
 * Where the transcript shows when messages were sent, as a chat app does: the
 * day above the first user message and above the first one of each new day,
 * and the time above one sent after the conversation was quiet for a while.
 * Keyed by message id. A message still being sent has no time yet: it is now.
 */
export function buildTimeDividers(
  messages: readonly StructuredMessage[],
  now: number = Date.now(),
): Map<string, TimeDivider> {
  const dividers = new Map<string, TimeDivider>();
  let previous: number | null = null;
  for (const message of messages) {
    const parsed = message.createdAt ? Date.parse(message.createdAt) : NaN;
    const at = Number.isFinite(parsed) ? parsed : message.role === 'user' ? now : NaN;
    if (!Number.isFinite(at)) continue;
    if (message.role === 'user') {
      if (previous === null || !sameDay(previous, at)) {
        dividers.set(message.id, { kind: 'day', at });
      } else if (at - previous >= AWAY_MS) {
        dividers.set(message.id, { kind: 'time', at });
      }
    }
    previous = previous === null ? at : Math.max(previous, at);
  }
  return dividers;
}

/** "Today", or the full date such as "October 14, 2026"; or a time of day. */
export function timeDividerLabel(
  divider: TimeDivider,
  locale: string,
  today: string,
  now: number = Date.now(),
): string {
  if (divider.kind === 'day' && sameDay(divider.at, now)) return today;
  return new Intl.DateTimeFormat(
    locale,
    divider.kind === 'time' ? { hour: 'numeric', minute: '2-digit' } : { dateStyle: 'long' },
  ).format(divider.at);
}

/** The centered label itself, plain text between messages. */
export const TimeDividerLine = memo(function TimeDividerLine({ divider }: { divider: TimeDivider }) {
  const { t, i18n } = useTranslation('chat');
  return (
    <div className="flex justify-center pb-2 pt-3" data-time-divider={divider.kind}>
      <time
        dateTime={new Date(divider.at).toISOString()}
        className="select-none text-xs font-light text-muted-foreground"
      >
        {timeDividerLabel(divider, i18n.language, t('transcript_today'))}
      </time>
    </div>
  );
});
