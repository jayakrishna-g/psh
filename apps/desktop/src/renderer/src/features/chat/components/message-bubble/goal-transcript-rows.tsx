import React from 'react';
import { LuGoal } from 'react-icons/lu';
import type { RuntimeEventMetadata } from 'cairnly-runtime-bindings/types';
import { cn } from '@/lib/utils';
import { Bubble, BubbleContent } from '@/ui/bubble';
import { Marker, MarkerContent, MarkerIcon } from '@/ui/marker';
import { Message, MessageContent } from '@/ui/message';
import { useMessageLayout } from '@/features/settings/lib/transcript-preferences';
import {
  goalRoundContent,
  type GoalDivider,
  type GoalDividerTone,
  type GoalTranscriptStrings,
} from '../../lib/goal-transcript';
import { MarkdownResponse } from './markdown-response';

/** Semantic accents only, so both themes work without a `dark:` variant. */
const TONE_CLASS: Record<GoalDividerTone, string> = {
  progress: 'text-muted-foreground',
  met: 'text-success',
  blocked: 'text-destructive',
  stopped: 'text-warning',
};

/**
 * Where a round ended: the verdict across the transcript, like Claude Code's
 * "Goal not met, task continues". The evaluator's full reason is on hover --
 * the next round's bubble already says what it asked for.
 */
export function GoalRoundDivider({ divider }: { divider: GoalDivider }) {
  return (
    <Marker
      role="status"
      variant="separator"
      className="py-2 text-xs"
      data-goal-divider
      data-goal-tone={divider.tone}
      title={divider.reason || undefined}
    >
      <MarkerIcon className="size-3.5">
        <LuGoal className={cn('size-3.5', TONE_CLASS[divider.tone])} />
      </MarkerIcon>
      <MarkerContent>{divider.label}</MarkerContent>
    </Marker>
  );
}

/**
 * Where a round began: the instruction the runtime gave it, on the user's
 * side because it does what a message from them would. A muted "Goal" header
 * says it is not one of theirs, and it has no edit, copy-as-prompt or
 * regenerate actions.
 */
export function GoalRoundBubble({
  messageId,
  event,
  strings,
}: {
  messageId: string;
  event: RuntimeEventMetadata;
  strings: GoalTranscriptStrings;
}) {
  const messageLayout = useMessageLayout();
  const align = messageLayout === 'sides' ? 'end' : 'start';
  const { title, body } = goalRoundContent(event, strings);
  return (
    <Message
      align={align}
      className="py-1"
      data-message-id={messageId}
      data-message-role="status"
      data-goal-round
    >
      <MessageContent>
        <Bubble variant="tinted" align={align}>
          <BubbleContent>
            <div className="flex items-center gap-1.5 text-sm" data-goal-round-header>
              <LuGoal aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="text-muted-foreground">{strings.label}</span>
              {title ? <span className="font-medium text-foreground">{title}</span> : null}
            </div>
            {body ? (
              <div className="mt-1 text-sm leading-relaxed">
                <MarkdownResponse>{body}</MarkdownResponse>
              </div>
            ) : null}
          </BubbleContent>
        </Bubble>
      </MessageContent>
    </Message>
  );
}
