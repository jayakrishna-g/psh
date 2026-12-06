import React, { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { Virtualizer } from '@tanstack/react-virtual';
import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { formatTimestamp, type TimestampCopy } from '@/lib/date';
import { useTimestampCopy } from '@/hooks/use-timestamp-copy';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';

type MessageTimelineRailProps = {
  messages: readonly StructuredMessage[];
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  rangeStart: number | null;
  rangeEnd: number | null;
};

/**
 * A rail of horizontal stripes anchored to the left edge of the chat scroll
 * area.
 *
 * Each stripe corresponds to a single ``role: 'user'`` message — the stripes
 * ignore assistant turns entirely so long answers never bury the user's
 * questions. The stripe for the bottommost visible user message is longer and
 * darker; inside a long assistant answer, the active stripe falls back to the
 * prompt that answer belongs to. Click a stripe → smooth-scroll the
 * virtualizer to that message. Hover → the stripe lengthens, and a tooltip
 * shows the first line of the question and its timestamp.
 *
 * The rail is intentionally narrow (~16-20 px hit target) so it sits in the
 * scroll gutter without competing with the conversation column for room.
 */
export const MessageTimelineRail = React.memo(function MessageTimelineRail({
  messages,
  virtualizer,
  rangeStart,
  rangeEnd,
}: MessageTimelineRailProps) {
  const { t } = useTranslation('chat');
  const timestampCopy = useTimestampCopy();
  // Keep each user prompt's original transcript index so timeline jumps work
  // even when the destination row is not currently mounted.
  const userEntries = useMemo(() => {
    const out: Array<{ index: number; message: StructuredMessage }> = [];
    for (let index = 0; index < messages.length; index += 1) {
      if (messages[index].role === 'user') {
        out.push({ index, message: messages[index] });
      }
    }
    return out;
  }, [messages]);

  // TanStack's range excludes overscan. Mark the latest visible user prompt,
  // or the nearest preceding prompt while reading a long assistant response.
  const activeIndex = useMemo(() => {
    if (userEntries.length === 0 || rangeStart === null || rangeEnd === null) {
      return null;
    }

    let lastBefore: number | null = null;
    let lastVisible: number | null = null;
    for (const entry of userEntries) {
      if (entry.index < rangeStart) {
        lastBefore = entry.index;
        continue;
      }
      if (entry.index <= rangeEnd) {
        lastVisible = entry.index;
        continue;
      }
      break;
    }

    return lastVisible ?? lastBefore ?? userEntries[0].index;
  }, [rangeEnd, rangeStart, userEntries]);

  // Auto-scroll the rail so the active stripe stays in view. Without this,
  // long conversations push older stripes off the bottom (or scroll the active
  // stripe past the top) and the rail becomes useless past ~30-50 messages.
  // `block: 'nearest'` is the key — it only scrolls if the stripe is already
  // outside the visible region, so it never fights the user's manual scroll
  // when they're inspecting other parts of the rail.
  const railRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (activeIndex === null) return;
    const el = railRef.current?.querySelector('[data-active-stripe="true"]');
    if (el && el instanceof HTMLElement) {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [activeIndex]);

  if (userEntries.length === 0) return null;

  const userMessageLabel = t('user_message');
  const emptyMessageLabel = t('empty_message');

  return (
    <div
      className={cn(
        'pointer-events-none absolute inset-y-0 left-0 z-10 hidden w-6 md:flex',
        'flex-col items-start justify-start pt-6',
      )}
      aria-hidden="false"
      role="navigation"
      aria-label={t('jump_previous_messages')}
    >
      <div
        ref={railRef}
        className="pointer-events-auto flex h-full flex-col items-start overflow-y-auto py-2"
      >
        {userEntries.map(({ index, message }) => (
          <TimelineStripe
            key={message.id ?? message.messageId ?? index}
            index={index}
            message={message}
            isActive={index === activeIndex}
            virtualizer={virtualizer}
            timestampCopy={timestampCopy}
            userMessageLabel={userMessageLabel}
            emptyMessageLabel={emptyMessageLabel}
          />
        ))}
      </div>
    </div>
  );
});

type TimelineStripeProps = {
  index: number;
  message: StructuredMessage;
  isActive: boolean;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  timestampCopy: TimestampCopy;
  userMessageLabel: string;
  emptyMessageLabel: string;
};

const TimelineStripe = React.memo(function TimelineStripe({
  index,
  message,
  isActive,
  virtualizer,
  timestampCopy,
  userMessageLabel,
  emptyMessageLabel,
}: TimelineStripeProps) {
  const preview = useMemo(() => previewLine(message.content), [message.content]);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            onClick={() =>
              virtualizer.scrollToIndex(index, { align: 'start', behavior: 'smooth' })
            }
            // The button is the full rail width and a 10px row, so the thin
            // stripe stays easy to hit; stripes grow toward the conversation.
            className={cn(
              'group/timeline-stripe flex h-2.5 w-6 shrink-0 items-center rounded-sm pl-1.5',
              'focus:outline-hidden focus-visible:ring-1 focus-visible:ring-ring',
            )}
            aria-label={preview || userMessageLabel}
            aria-current={isActive ? 'true' : undefined}
            data-active-stripe={isActive ? 'true' : undefined}
          />
        }
      >
        <span
          className={cn(
            'h-0.5 rounded-full transition-[width,background-color] duration-150',
            isActive
              ? 'w-4 bg-foreground/70'
              : 'w-2.5 bg-muted-foreground/30 group-hover/timeline-stripe:w-4 group-hover/timeline-stripe:bg-muted-foreground/60',
          )}
        />
      </TooltipTrigger>
      <TooltipContent side="right" className="max-w-xs">
        <div className="flex flex-col gap-0.5">
          <span className="line-clamp-3 whitespace-pre-wrap text-xs leading-snug">
            {preview || emptyMessageLabel}
          </span>
          {message.createdAt && (
            <span className="text-xs text-muted-foreground">
              {formatTimestamp(message.createdAt, timestampCopy)}
            </span>
          )}
        </div>
      </TooltipContent>
    </Tooltip>
  );
});

/** First non-empty trimmed line, truncated. */
function previewLine(content: string): string {
  if (!content) return '';
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed.length > 140 ? `${trimmed.slice(0, 139)}…` : trimmed;
  }
  return '';
}
