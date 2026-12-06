import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown } from 'lucide-react';
import type { LottieRefCurrentProps } from 'lottie-react';
import type { ContentPart } from 'cairnly-runtime-bindings/structured';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import workingLoaderAnimation from '@/assets/working-loader.json';
import { usePendingDeferred, useStreamingContent } from '@/features/chat/hooks/use-stream-state';
import { streamedOutputChars, turnOutputTokens } from '@/features/chat/lib/turn-output';
import { useTurnOutputMeter } from '@/features/chat/state/turn-output-meters';
import {
  approximate,
  formatElapsed,
  formatTokenCount,
  workingPhase,
  type WorkingPhase,
} from './working-phase';

// Lazy: the Lottie player is several hundred KB, and the chat screen opens
// long before a turn first needs this mark. Until it arrives, an empty box of
// the same size holds its place.
const Lottie = React.lazy(() => import('lottie-react'));

/**
 * Brand loading indicator: a recolored Lottie sparkles animation, held
 * still under reduced motion. Memoized: the mark never depends on the timer
 * or token counts beside it.
 */
export const WorkingSpinner = React.memo(function WorkingSpinner({ active = true }: { active?: boolean }) {
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const player = useRef<LottieRefCurrentProps>(null);
  const playing = active && !reduceMotion;
  const syncPlayback = useCallback(() => {
    if (playing) player.current?.play();
    else player.current?.pause();
  }, [playing]);
  useEffect(syncPlayback, [syncPlayback]);
  return (
    <Suspense fallback={<span aria-hidden data-working-spinner className="size-6 shrink-0" />}>
      <Lottie
        lottieRef={player}
        animationData={workingLoaderAnimation}
        loop={!reduceMotion}
        autoplay={false}
        onDOMLoaded={syncPlayback}
        aria-hidden
        data-working-spinner
        className="size-6 shrink-0"
      />
    </Suspense>
  );
});

const PHASE_LABEL_KEYS = {
  thinking: 'working_phase_thinking',
  working: 'working_phase_working',
  tools: 'working_phase_tools',
  waiting: 'working_phase_waiting',
  answer: 'working_phase_answer',
  approval: 'working_phase_approval',
  input: 'working_phase_input',
} as const satisfies Record<WorkingPhase, string>;

/**
 * Hold a phase on screen for a moment before the next replaces it, so a
 * burst of quick tool calls reads as steady progress rather than a strobe.
 */
function useSteadyPhase(next: WorkingPhase, enabled: boolean, holdMs = 400): WorkingPhase {
  const [shown, setShown] = useState(next);
  const shownAt = useRef(0);
  useEffect(() => {
    if (!enabled || next === shown) return undefined;
    const show = () => {
      shownAt.current = performance.now();
      setShown(next);
    };
    const wait = holdMs - (performance.now() - shownAt.current);
    if (wait <= 0) {
      show();
      return undefined;
    }
    const timer = window.setTimeout(show, wait);
    return () => window.clearTimeout(timer);
  }, [next, shown, enabled, holdMs]);
  return shown;
}

const NO_PARTS: readonly ContentPart[] = [];

export function WorkingStatus({
  workspaceId,
  chatId,
  active,
  reserved,
  turnStartedAt = null,
  startedAtIso = null,
}: {
  workspaceId: string;
  chatId: string;
  active: boolean;
  reserved: boolean;
  turnStartedAt?: number | null;
  startedAtIso?: string | null;
}) {
  const { t } = useTranslation('chat');
  const visible = useConversationVisible();
  const updating = active && visible;
  // While streaming, show what the turn is doing with a live elapsed timer
  // and the turn's output tokens. After the turn ends we keep the box
  // (content hidden) so the space stays reserved — no layout jump. It
  // collapses to nothing once the user scrolls up (parent flips `reserved`).
  //
  // Start-time resolution, so the clock survives chat switches AND reloads
  // instead of restarting from 0:
  //   1. user message createdAt — server-assigned, survives a full reload
  //   2. turnStartedAt — client-stamped at turn start, survives chat switches
  //      within the session (lost on reload)
  //   3. Date.now() — last resort for a fresh send before either exists
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!updating) return;
    const parsedIso = startedAtIso ? Date.parse(startedAtIso) : NaN;
    const start = Number.isFinite(parsedIso) ? parsedIso : turnStartedAt ?? Date.now();
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [updating, startedAtIso, turnStartedAt]);

  const streamWorkspaceId = updating ? workspaceId : null;
  const streamChatId = updating ? chatId : null;
  const snapshot = useStreamingContent(streamWorkspaceId, streamChatId);
  const pending = usePendingDeferred(streamWorkspaceId, streamChatId);
  const meter = useTurnOutputMeter(streamWorkspaceId, streamChatId);
  const parts = snapshot?.contentParts ?? NO_PARTS;
  const chars = streamedOutputChars(parts);
  const phase = useSteadyPhase(workingPhase({ parts, pending, retry: snapshot?.llmRetryStatus ?? null }), updating);
  const output = meter ? turnOutputTokens(meter, snapshot?.id ?? null, chars) : null;

  if (!active && !reserved) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      aria-hidden={!active}
      data-working-status
      className="mb-1.5 flex h-8 items-center pl-0.5 pr-1 font-mono text-xs text-muted-foreground"
    >
      <span className={active ? 'flex min-w-0 max-w-full items-center gap-2' : 'invisible flex min-w-0 max-w-full items-center gap-2'}>
        <WorkingSpinner active={updating} />
        <span className="min-w-0 truncate italic" data-working-phase={phase}>
          {t(PHASE_LABEL_KEYS[phase])}…
        </span>
        {/* Live figures stay out of the announcement; the phase is enough. */}
        <span aria-hidden className="inline-flex shrink-0 items-center gap-1 tabular-nums">
          <span className="text-muted-foreground/40">·</span>
          {formatElapsed(elapsed)}
        </span>
        {output && output.tokens > 0 && (
          <span
            aria-hidden
            data-working-tokens
            data-estimated={output.estimated || undefined}
            className="inline-flex shrink-0 items-center gap-0.5 tabular-nums"
            title={t('working_tokens_hint')}
          >
            <span className="text-muted-foreground/40">·</span>
            <ArrowDown className="ml-1 size-3" />
            {t('working_tokens', { value: approximate(formatTokenCount(output.tokens), output.estimated) })}
          </span>
        )}
      </span>
    </div>
  );
}
