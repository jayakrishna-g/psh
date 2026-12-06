import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { GoalStatus } from 'cairnly-runtime-bindings/types';
import {
  LuCircleCheck,
  LuCircleSlash,
  LuGoal,
  LuMaximize2,
  LuMinimize2,
  LuPause,
  LuPencil,
  LuPlay,
  LuTrash2,
} from 'react-icons/lu';
import { cn } from '@/lib/utils';
import { IconButton } from '@/ui/icon-button';
import { useElapsed } from '@/features/chat/hooks/use-elapsed';
import { useGoalStatus } from '@/features/chat/hooks/use-goal-status';
import {
  goalPillView,
  type GoalPillStrings,
  type GoalTone,
} from '@/features/chat/composer/goal-pill-view';
import { ComposerAttachment } from '../composer-attachment';
import { GoalEditDialog } from './goal-edit-dialog';

type GoalComposerPillProps = {
  workspaceId: string;
  chatId: string;
  /** Drives the re-read: a finished turn is when a verdict has been written. */
  isStreaming: boolean;
  /**
   * The turn is parked on an approval. The goal is not progressing and will
   * not until the user answers, so this says so rather than hiding: a run
   * that quietly waits is the one people come back to after half an hour
   * wondering why nothing happened.
   */
  awaitingApproval?: boolean;
};

const TONE_ICON: Record<GoalTone, React.ComponentType<{ className?: string }>> = {
  running: LuGoal,
  waiting: LuGoal,
  idle: LuGoal,
  paused: LuGoal,
  met: LuCircleCheck,
  blocked: LuCircleSlash,
};

/**
 * Only the accent differs; the layout is the same in every state.
 *
 * Semantic utilities, not palette ones: these resolve through the theme's
 * own `--success` / `--warning` / `--info` tokens, so each works in both
 * themes without a `dark:` variant. `semantic-theme-colors.test.mts` fails
 * the build on a raw palette utility -- and it scans comments too, so this
 * one names no shade.
 */
const TONE_CLASS: Record<GoalTone, string> = {
  running: 'text-info',
  waiting: 'text-muted-foreground',
  idle: 'text-muted-foreground',
  paused: 'text-warning',
  met: 'text-success',
  blocked: 'text-destructive',
};

/**
 * The live goal indicator, tucked on the composer's top edge with the agents
 * strip (composer-attachment.tsx), so it reads as part of the composer rather
 * than a card floating over the transcript.
 *
 * One row: the state, the condition and how long the run has taken, then the
 * actions -- edit, clear, pause or resume, and the details (rounds, spend and
 * what the last check said), which stay folded until asked for.
 *
 * Deliberately *not* hidden while streaming: a goal taking its rounds is
 * exactly when this matters, and it is the only surface that explains why the
 * agent keeps starting new turns on its own.
 */
export function GoalComposerPill({
  workspaceId,
  chatId,
  isStreaming,
  awaitingApproval,
}: GoalComposerPillProps) {
  const { t } = useTranslation('chat');
  const { goal, readAt, busy, pause, resume, clear, update } = useGoalStatus(
    workspaceId,
    chatId,
    isStreaming,
  );
  const [expanded, setExpanded] = useState(false);
  // The goal as it was when the dialog opened. The dialog saves against that
  // goal's id, so one replaced from another window meanwhile is refused (409)
  // rather than edited in its place.
  const [editing, setEditing] = useState<GoalStatus | null>(null);

  const strings = useMemo<GoalPillStrings>(() => ({
    status: {
      running: t('goal_status_running'),
      waiting: t('goal_status_waiting'),
      idle: t('goal_status_idle'),
      paused: t('goal_status_paused'),
      met: t('goal_status_met'),
      blocked: t('goal_status_blocked'),
    },
    awaitingApproval: t('goal_status_awaiting_approval'),
    rounds: (round, max) => t('goal_pill_rounds', { rounds: round, max }),
    roundsTaken: (rounds) => t('goal_pill_rounds_taken', { rounds }),
    tokens: (spent) => t('goal_pill_tokens', { spent }),
    tokensOfBudget: (spent, budget) => t('goal_pill_tokens_budget', { spent, budget }),
  }), [t]);

  const view = useMemo(
    () => goalPillView(goal, strings, { awaitingApproval }),
    [goal, strings, awaitingApproval],
  );
  // The runtime reports the duration as of the read; while the loop runs it
  // counts on from there, and otherwise it holds the reported value.
  const startedAt = view ? readAt / 1000 - view.elapsedSeconds : null;
  const elapsed = useElapsed(
    startedAt,
    startedAt === null || !view ? null : startedAt + view.elapsedSeconds,
    Boolean(view?.ticking),
  );
  if (!view || !goal) return null;

  const Icon = TONE_ICON[view.tone];
  const detailsId = `goal-details-${chatId}`;
  return (
    <ComposerAttachment
      edge="top"
      role="status"
      aria-live="polite"
      className="flex min-w-0 flex-col"
      data-testid="goal-composer-pill"
      data-goal-tone={view.tone}
    >
      <div className="flex min-w-0 items-center gap-2 py-1 pr-1.5 pl-3 text-xs leading-5">
        <Icon
          className={cn(
            'size-3.5 shrink-0',
            TONE_CLASS[view.tone],
            view.tone === 'running' && 'animate-pulse',
          )}
        />
        <span className="shrink-0 font-medium text-foreground">{view.status}</span>
        <span className="min-w-0 truncate text-muted-foreground" title={view.objective}>
          {view.objective}
        </span>
        {view.showElapsed && elapsed ? (
          <>
            <span aria-hidden className="text-muted-foreground/40">•</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">{elapsed}</span>
          </>
        ) : null}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {view.canEdit ? (
            <IconButton
              icon={LuPencil}
              label={t('goal_pill_edit')}
              size="icon-xs"
              variant="ghost-muted"
              disabled={busy}
              onClick={() => setEditing(goal)}
            />
          ) : null}
          {view.canClear ? (
            <IconButton
              icon={LuTrash2}
              label={t('goal_pill_clear')}
              size="icon-xs"
              variant="ghost-muted"
              disabled={busy}
              onClick={() => void clear()}
            />
          ) : null}
          {view.canPause ? (
            <IconButton
              icon={LuPause}
              label={t('goal_pill_pause')}
              size="icon-xs"
              variant="ghost-muted"
              disabled={busy}
              onClick={() => void pause()}
            />
          ) : null}
          {view.canResume ? (
            <IconButton
              icon={LuPlay}
              label={t('goal_pill_resume')}
              size="icon-xs"
              variant="ghost-muted"
              disabled={busy}
              onClick={() => void resume()}
            />
          ) : null}
          {view.hasDetails ? (
            <IconButton
              icon={expanded ? LuMinimize2 : LuMaximize2}
              label={expanded ? t('goal_pill_collapse') : t('goal_pill_expand')}
              size="icon-xs"
              variant="ghost-muted"
              aria-expanded={expanded}
              aria-controls={detailsId}
              onClick={() => setExpanded((open) => !open)}
            />
          ) : null}
        </div>
      </div>
      {/* Indented under the state word: the row's pl-3, the icon and its gap. */}
      {expanded && view.hasDetails ? (
        <div id={detailsId} className="flex flex-col gap-0.5 pr-3 pb-2 pl-8 text-xs leading-5 text-muted-foreground">
          {view.rounds || view.tokens ? (
            <div className="tabular-nums">
              {[view.rounds, view.tokens].filter(Boolean).join(' · ')}
            </div>
          ) : null}
          {view.reason ? <p className="break-words">{view.reason}</p> : null}
        </div>
      ) : null}
      {editing ? (
        <GoalEditDialog
          goal={editing}
          onSave={(change) => update(editing.id, change)}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </ComposerAttachment>
  );
}
