import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

type SnoozeState = {
  /** `workspaceId:chatId` → the time (ms since epoch) the chat comes back. */
  until: Record<string, number>;
  snooze: (key: string, until: number) => void;
  wake: (key: string) => void;
  /** Forgets the snoozes that have ended. */
  prune: (now: number) => void;
};

/**
 * Chats the user set aside for a while, T3 Code's "Snoozed": they leave the
 * inbox for their own shelf and come back when the time is up. Kept on this
 * device; a snooze is a view of the list, not a state of the chat.
 */
export const useChatSnoozeStore = create<SnoozeState>()(
  persist(
    (set) => ({
      until: {},
      snooze: (key, until) => set((state) => ({ until: { ...state.until, [key]: until } })),
      wake: (key) => set((state) => {
        if (!(key in state.until)) return state;
        const { [key]: _gone, ...rest } = state.until;
        return { until: rest };
      }),
      prune: (now) => set((state) => {
        const running = runningSnoozes(state.until, now);
        return running === state.until ? state : { until: running };
      }),
    }),
    {
      name: 'cairnly-desktop-chat-snoozes',
      version: 1,
      partialize: ({ until }) => ({ until }),
    },
  ),
);

export const chatSnoozeKey = (workspaceId: string, chatId: string) => `${workspaceId}:${chatId}`;

export function isSnoozed(until: Record<string, number>, key: string, now: number): boolean {
  const at = until[key];
  return typeof at === 'number' && at > now;
}

/** The snooze choices, as the time they end: an hour from now, or tomorrow at 9. */
export function snoozeEnd(choice: 'hour' | 'tomorrow', now: Date): number {
  if (choice === 'hour') return now.getTime() + 60 * 60 * 1000;
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return tomorrow.getTime();
}

/** The snoozes that have not ended yet; the same object when none has. */
export function runningSnoozes(until: Record<string, number>, now: number): Record<string, number> {
  const entries = Object.entries(until);
  const running = entries.filter(([, at]) => at > now);
  return running.length === entries.length ? until : Object.fromEntries(running);
}

/** setTimeout caps near 24.8 days; a longer snooze re-checks daily. */
const LONGEST_SNOOZE_WAIT_MS = 24 * 60 * 60 * 1000;

/** How long until the next snooze ends (a little after, so it has), or null when none runs. */
export function nextSnoozeWait(until: Record<string, number>, now: number): number | null {
  const next = Object.values(until).filter((at) => at > now).sort((a, b) => a - b)[0];
  return next === undefined ? null : Math.min(next - now + 50, LONGEST_SNOOZE_WAIT_MS);
}

/**
 * The snoozes still running, and a clock that ticks when each one ends, so
 * the list brings a chat back without waiting for something else to render.
 * Ended snoozes leave the store as the clock passes them.
 */
export function useActiveChatSnoozes(): { until: Record<string, number>; now: number } {
  const until = useChatSnoozeStore((state) => state.until);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const current = Date.now();
    useChatSnoozeStore.getState().prune(current);
    setNow(current);
  }, [until]);
  useEffect(() => {
    const wait = nextSnoozeWait(until, now);
    if (wait === null) return undefined;
    // Each tick re-runs this effect, which waits for the snooze after it.
    const timer = setTimeout(() => {
      const current = Date.now();
      useChatSnoozeStore.getState().prune(current);
      setNow(current);
    }, wait);
    return () => clearTimeout(timer);
  }, [until, now]);
  return { until, now };
}
