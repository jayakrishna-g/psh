import React, { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Clock3Icon,
  CornerUpLeftIcon,
  LoaderIcon,
  PauseIcon,
  XIcon,
} from 'lucide-react';
import type { QueuedPrompt, SteeringPrompt, SteerQueuedPromptResult } from 'cairnly-runtime-bindings/types';
import { cn } from '@/lib/utils';
import { Bubble, BubbleContent } from '@/ui/bubble';
import { Message, MessageContent } from '@/ui/message';
import { PendingAttachments, pendingPromptText, type PendingDraftScope, type PendingScratchRefs } from './pending-attachments';
import { settle } from '@/lib/settle';

/** The composer's explanation for a refused Steer now. */
export type SteerRefusal = { queueId: string; key: string; queueKey: string };

/** Identity of the queue's contents, in order. */
export function queueKeyOf(queuedPrompts: readonly Pick<QueuedPrompt, 'queue_id'>[]): string {
  return queuedPrompts.map((item) => item.queue_id).join('\n');
}

/** A refusal describes the queue as it was; once that changes it is stale. */
export function currentSteerRefusal(
  refusal: SteerRefusal | null,
  queuedPrompts: readonly Pick<QueuedPrompt, 'queue_id'>[],
): SteerRefusal | null {
  return refusal && refusal.queueKey === queueKeyOf(queuedPrompts) ? refusal : null;
}

export function steerRefusalKey(result: SteerQueuedPromptResult): string {
  switch (result.reason) {
    case 'images_need_scratchpad':
      return 'composer_steer_refused_images';
    case 'scratchpad_unavailable':
    case 'scratchpad_reference_not_in_prompt':
    case 'scratchpad_reference_missing':
      return 'composer_steer_refused_attachment';
    case 'not_queued':
      return 'composer_steer_refused_started';
    case 'unavailable':
      return 'composer_steer_refused_unavailable';
    default:
      return 'composer_steer_failed';
  }
}

const STATUS = 'flex items-center gap-1 text-xs text-muted-foreground';
const ACTION = 'flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-foreground hover:bg-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50';

/** A user message that has not reached the agent yet, drawn as the bubble it will become. */
function PendingBubble({
  prompt,
  draftId,
  refs,
  scope,
  children,
  ...props
}: {
  prompt: string;
  draftId?: string | null;
  refs?: PendingScratchRefs;
  scope: PendingDraftScope;
  children: React.ReactNode;
} & React.ComponentProps<'div'>) {
  // Attachment tokens become chips, as on the sent bubble.
  const text = pendingPromptText(prompt, refs);
  return (
    <Message align="start" className="py-0.5" {...props}>
      <MessageContent className="gap-1">
        {!!refs?.length && (
          <div className="max-w-[80%]">
            <PendingAttachments draftId={draftId} refs={refs} scope={scope} />
          </div>
        )}
        {text && (
          <Bubble variant="pending" align="start">
            <BubbleContent className="line-clamp-3 whitespace-pre-wrap">{text}</BubbleContent>
          </Bubble>
        )}
        {children}
      </MessageContent>
    </Message>
  );
}

/**
 * Messages waiting for the agent, pinned above the composer while the reply
 * streams above them. They read top to bottom in the order the agent will see
 * them: steered messages join the current turn at its next step, queued ones
 * each start a turn after this reply. After the user's Stop they are held:
 * nothing moves until Resume, while new messages still run.
 */
export function QueuedPrompts({
  queuedPrompts,
  steeringPrompts = [],
  isBusy,
  held = false,
  runtimeUrl = null,
  workspaceId = null,
  onRemove,
  onResume,
  onSteer,
}: {
  queuedPrompts: readonly QueuedPrompt[];
  steeringPrompts?: readonly SteeringPrompt[];
  isBusy: boolean;
  /** The user's Stop paused the queue until Resume. */
  held?: boolean;
  /** Where the messages' attachment drafts live, to name their chips. */
  runtimeUrl?: string | null;
  workspaceId?: string | null;
  onRemove?: (queueId: string) => void;
  onResume?: () => void;
  onSteer?: (queueId: string) => Promise<SteerQueuedPromptResult>;
}) {
  const { t } = useTranslation('chat');
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  // The refused prompt and why, shown next to that prompt until the queue
  // changes (the prompt runs, is removed, or another one is queued).
  const [refusal, setRefusal] = useState<SteerRefusal | null>(null);
  const queueKey = useRef('');
  useLayoutEffect(() => {
    queueKey.current = queueKeyOf(queuedPrompts);
  });
  const error = currentSteerRefusal(refusal, queuedPrompts);
  // A steered message waits here only until a model request takes it; from
  // then on the transcript shows it as the user's message.
  const userSteeringPrompts = steeringPrompts.filter(
    (item) => item.source === 'user' && item.state !== 'applied',
  );
  // The Runtime's own wakeups, such as a worker update for Space Assistant, are
  // not the user's messages: like system steering they get no bubble. A Stop
  // still counts them as paused, so Resume stays reachable.
  const userQueued = queuedPrompts.filter((item) => !item.runtime_event);
  const heldWakeups = held ? queuedPrompts.length - userQueued.length : 0;
  if (!userQueued.length && !userSteeringPrompts.length && !heldWakeups) return null;
  const scope = { runtimeUrl, workspaceId };
  // The queue moves only when the user resumes it: after a Stop, even while a
  // new message runs; otherwise whenever nothing is running.
  const queuePaused = userQueued.length > 0 && (held || !isBusy);
  // Steered messages wait with a stopped queue; a running turn takes them.
  const heldSteering = held && !isBusy ? userSteeringPrompts : [];
  const paused = !!onResume && (queuePaused || heldSteering.length > 0 || heldWakeups > 0);
  // A held queue has no turn to steer into until a new message runs.
  const canSteer = !!onSteer && !(held && !isBusy);

  const steer = async (id: string) => {
    setRefusal(null);
    setPending((current) => new Set([...current, id]));
    const steered = await settle(async () => {
      const result = await onSteer?.(id);
      if (result && !result.steered) {
        setRefusal({ queueId: id, key: steerRefusalKey(result), queueKey: queueKey.current });
      }
    });
    if (!steered.ok) {
      setRefusal({ queueId: id, key: 'composer_steer_failed', queueKey: queueKey.current });
    }
    setPending((current) => {
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  };

  return (
    <div
      data-composer-queue
      className="flex max-h-56 flex-col overflow-y-auto overscroll-contain pb-1"
      aria-live="polite"
    >
      {paused && (
        <div data-queue-paused className={cn(STATUS, 'py-0.5')}>
          <Clock3Icon className="size-3" aria-hidden />
          <span>{t('composer_queued_count', { count: userQueued.length + heldWakeups + heldSteering.length })} · {t('composer_queue_paused')}</span>
          <button type="button" className={ACTION} onClick={onResume}>
            {t('composer_resume_queue')}
          </button>
        </div>
      )}
      {userSteeringPrompts.map((item) => {
        const waiting = heldSteering.includes(item);
        return (
          <PendingBubble
            key={item.steering_id}
            data-steering-prompt={item.steering_id}
            prompt={item.prompt}
            draftId={item.scratch_draft_id}
            refs={item.scratch_refs}
            scope={scope}
          >
            <div className={STATUS} data-steering-state={waiting ? 'held' : item.state}>
              {waiting ? (
                <PauseIcon className="size-3" aria-hidden />
              ) : (
                <CornerUpLeftIcon className="size-3 text-primary motion-safe:animate-pulse" aria-hidden />
              )}
              {t(waiting ? 'composer_queue_paused' : 'composer_steering_pending')}
            </div>
          </PendingBubble>
        );
      })}
      {userQueued.map((item) => (
        <PendingBubble
          key={item.queue_id}
          data-queued-prompt={item.queue_id}
          prompt={item.prompt}
          draftId={item.scratch_draft_id}
          refs={item.scratch_refs}
          scope={scope}
        >
          <div className={STATUS} data-queue-state={queuePaused ? 'paused' : 'queued'}>
            {queuePaused ? <PauseIcon className="size-3" aria-hidden /> : <Clock3Icon className="size-3" aria-hidden />}
            <span>{t(queuePaused ? 'composer_queue_paused' : 'composer_queued_hint')}</span>
            {canSteer && (
              <button
                type="button"
                data-steer-prompt={item.queue_id}
                disabled={pending.has(item.queue_id)}
                title={t('composer_steer_hint')}
                onClick={() => void steer(item.queue_id)}
                className={cn(ACTION, 'ml-1')}
              >
                {pending.has(item.queue_id) ? (
                  <LoaderIcon className="size-3 animate-spin" aria-hidden />
                ) : (
                  <CornerUpLeftIcon className="size-3" aria-hidden />
                )}
                {t('composer_steer_now')}
              </button>
            )}
            {onRemove && (
              <button
                type="button"
                className="flex size-5 items-center justify-center rounded-md hover:bg-hover hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onRemove(item.queue_id)}
                aria-label={t('composer_remove_queued')}
                title={t('composer_remove_queued')}
              >
                <XIcon className="size-3" />
              </button>
            )}
          </div>
          {error?.queueId === item.queue_id && (
            <p role="status" data-steer-refusal className="max-w-[80%] text-xs text-destructive">
              {t(error.key)}
            </p>
          )}
        </PendingBubble>
      ))}
      {error && !queuedPrompts.some((item) => item.queue_id === error.queueId) && (
        <p role="status" data-steer-refusal className="text-xs text-destructive">
          {t(error.key)}
        </p>
      )}
    </div>
  );
}
