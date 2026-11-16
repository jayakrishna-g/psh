import { useCallback } from 'react';
import { create } from 'zustand';

/**
 * The user's own call on the details card, and whether an automatic reason
 * (overflow, an open side panel) was holding it off when they made it.
 */
type ManualChoice = { open: boolean; autoOff: boolean };

type ChatDetailsState = {
  manual: ManualChoice | null;
  choose: (manual: ManualChoice) => void;
};

export const useChatDetailsStore = create<ChatDetailsState>()((set) => ({
  manual: null,
  choose: (manual) => set({ manual }),
}));

/**
 * Whether the chat's details card shows. It is on for every chat, and off only
 * when the pane overflows (too narrow to sit beside the conversation), the side
 * panel is open, or the user turned it off. Turning it off sticks; turning it on
 * over an automatic reason lasts until that reason changes.
 */
export function chatDetailsOpen({
  autoOff,
  manual,
}: {
  autoOff: boolean;
  manual: ManualChoice | null;
}): boolean {
  if (manual && (!manual.open || manual.autoOff === autoOff)) return manual.open;
  return !autoOff;
}

export function useChatDetailsVisibility(autoOff: boolean) {
  const manual = useChatDetailsStore((state) => state.manual);
  const choose = useChatDetailsStore((state) => state.choose);
  const open = chatDetailsOpen({ autoOff, manual });
  const toggle = useCallback(
    () => choose({ open: !open, autoOff }),
    [choose, open, autoOff],
  );
  return { open, toggle };
}
