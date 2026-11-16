import { useCallback, useState } from 'react';

/**
 * What the reader opened in each message this session: its "Worked" section
 * and its tool panels. The transcript only keeps on-screen rows mounted and
 * remounts on every chat switch, so state kept in the row was lost whenever
 * it scrolled out of view. T3 Code keeps these at the timeline and saves them
 * with the chat's scroll position; this does the same per message.
 *
 * Kept in memory only, like the scroll memory (chat-scroll-memory.ts).
 */
export type MessageDisclosures = {
  /** The reader's own choice for the "Worked" section; absent = its default. */
  workOpen?: boolean;
  toolPanels?: ReadonlySet<string>;
};

const MAX_REMEMBERED_MESSAGES = 2000;
const memory = new Map<string, MessageDisclosures>();

export function disclosureKey(workspaceId: string, chatId: string, messageId: string): string {
  return `${workspaceId}\u001f${chatId}\u001f${messageId}`;
}

export function recallDisclosures(key: string | null): MessageDisclosures | undefined {
  return key ? memory.get(key) : undefined;
}

export function rememberDisclosures(key: string | null, patch: MessageDisclosures): void {
  if (!key) return;
  const next = { ...memory.get(key), ...patch };
  memory.delete(key);
  memory.set(key, next);
  while (memory.size > MAX_REMEMBERED_MESSAGES) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

export function clearDisclosureMemoryForTests(): void {
  memory.clear();
}

/** Whether the "Worked" section is open: the reader's last choice, else `defaultOpen`. */
export function useRememberedWorkOpen(key: string | null, defaultOpen: boolean) {
  const [open, setOpenState] = useState(() => recallDisclosures(key)?.workOpen ?? defaultOpen);
  const setOpen = useCallback((next: boolean) => {
    rememberDisclosures(key, { workOpen: next });
    setOpenState(next);
  }, [key]);
  return [open, setOpen] as const;
}

/** The message's open tool panels, kept across remounts. */
export function useRememberedToolPanels(key: string | null) {
  const [panels, setPanels] = useState<ReadonlySet<string>>(() => recallDisclosures(key)?.toolPanels ?? new Set());
  const toggle = useCallback((panelId: string) => {
    setPanels((previous) => {
      const next = new Set(previous);
      if (next.has(panelId)) next.delete(panelId);
      else next.add(panelId);
      rememberDisclosures(key, { toolPanels: next });
      return next;
    });
  }, [key]);
  return [panels, toggle] as const;
}
