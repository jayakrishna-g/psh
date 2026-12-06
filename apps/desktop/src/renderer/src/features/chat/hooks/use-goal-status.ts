/**
 * The chat's goal, kept current, plus the three actions on it.
 *
 * Read from the runtime rather than from the stream: the record is the single
 * source of truth (it survives a restart, and a second window can pause it),
 * and the status route already computes everything the indicator shows. A
 * stream event would only ever be a hint to re-read it.
 *
 * Re-read on three occasions: on mount, whenever a turn finishes -- that is
 * when a round's verdict has just been written -- and while the loop is armed,
 * on a slow timer, which is what notices a goal paused from elsewhere.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearChatGoal,
  fetchChatGoal,
  isRuntimeError,
  pauseChatGoal,
  resumeChatGoal,
  updateChatGoal,
  type GoalUpdate,
} from 'cairnly-runtime-bindings/api';
import type { GoalStatus } from 'cairnly-runtime-bindings/types';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';

/** Slow on purpose: the turn-end refresh is what carries a running goal. */
const POLL_MS = 15_000;

/** How an edit ended. `conflict`: the goal was replaced, cleared or finished meanwhile. */
export type GoalUpdateResult =
  | { ok: true }
  | { ok: false; conflict: boolean; message: string };

/** The goal, and when it was read: the elapsed clock counts up from there. */
type Reading = { goal: GoalStatus | null; at: number };

export function useGoalStatus(
  workspaceId: string,
  chatId: string,
  isStreaming: boolean,
) {
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const [reading, setReading] = useState<Reading>({ goal: null, at: 0 });
  const goal = reading.goal;
  const setGoal = useCallback((next: GoalStatus | null) => setReading({ goal: next, at: Date.now() }), []);
  const [busy, setBusy] = useState(false);

  // A chat with no goal is the common case, and the one that must not cost
  // anything: once a fetch comes back empty, the timer stops until something
  // sets a goal (a turn ending, or this component remounting, re-reads).
  const active = Boolean(goal);

  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!runtimeUrl || !workspaceId || !chatId || chatId === '__new__') return;
    // Read, then write -- one `await` before the only setState, rather than a
    // try/catch with a setState in each branch. The turn-end effect below
    // calls this directly, and a setState the effect body can reach without
    // awaiting anything cascades renders, which is what
    // react-hooks/set-state-in-effect rejects. A runtime that cannot be
    // reached resolves to no goal: showing a stale one as though it were live
    // is worse than showing none, and an error above the composer is worse
    // than both.
    const next = await fetchChatGoal(runtimeUrl, workspaceId, chatId).then(
      (goal) => goal,
      () => null,
    );
    if (alive.current) setGoal(next);
  }, [runtimeUrl, workspaceId, chatId, setGoal]);

  // `isStreaming` in the dependencies is the point: the falling edge is a
  // finished turn, which is exactly when a round's verdict has been written.
  useEffect(() => {
    void refresh();
  }, [refresh, isStreaming]);

  useEffect(() => {
    if (!active || !goal?.armed) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, goal?.armed, refresh]);

  const act = useCallback(
    async (call: (url: string, ws: string, chat: string) => Promise<GoalStatus | null>) => {
      if (!runtimeUrl) return;
      setBusy(true);
      // `then`, not try/finally: the React Compiler cannot lower a statement
      // with a `finally` clause, and one function it cannot lower makes it
      // skip the whole hook (react-compiler-coverage.test.mts). The outcome
      // is tagged, so a failed call stays distinguishable from a successful
      // read of "no goal" (`null`), and the busy flag clears on both paths.
      const settled = await call(runtimeUrl, workspaceId, chatId).then(
        (next) => ({ ok: true as const, next }),
        () => ({ ok: false as const, next: null }),
      );
      if (!alive.current) return;
      if (settled.ok) setGoal(settled.next);
      setBusy(false);
      // Re-read instead of guessing: whatever the runtime now holds is the
      // answer, including "the goal is gone".
      if (!settled.ok) await refresh();
    },
    [runtimeUrl, workspaceId, chatId, refresh, setGoal],
  );

  /** An edit, reported back rather than swallowed: the dialog shows why it failed. */
  const update = useCallback(
    async (goalId: string, change: GoalUpdate): Promise<GoalUpdateResult> => {
      if (!runtimeUrl) return { ok: false, conflict: false, message: '' };
      setBusy(true);
      const settled = await updateChatGoal(runtimeUrl, workspaceId, chatId, goalId, change).then(
        (next) => ({ ok: true as const, next }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      if (!alive.current) return { ok: false, conflict: false, message: '' };
      setBusy(false);
      if (settled.ok) {
        setGoal(settled.next);
        return { ok: true };
      }
      const { error } = settled;
      const conflict = isRuntimeError(error) && (error.status === 409 || error.status === 404);
      // A goal that moved underneath the edit is shown as it now is.
      if (conflict) await refresh();
      return {
        ok: false,
        conflict,
        message: error instanceof Error ? error.message : String(error),
      };
    },
    [runtimeUrl, workspaceId, chatId, refresh, setGoal],
  );

  return {
    goal,
    /** `Date.now()` when `goal` was read. */
    readAt: reading.at,
    busy,
    refresh,
    update,
    pause: useCallback(() => act(pauseChatGoal), [act]),
    resume: useCallback(() => act(resumeChatGoal), [act]),
    clear: useCallback(() => act(clearChatGoal), [act]),
  };
}
