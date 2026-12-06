import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

type SecondarySidebarState = {
  /** Whether the side panel's navigator column (explorer, Git, …) is out. */
  open: boolean;
  setOpen: (open: boolean) => void;
};

/**
 * The navigator column is put away until asked for, as VS Code's side bar:
 * one choice on this machine, kept across chats and restarts. Its activity
 * bar picks the view; the strip's toggle and a second click on the active
 * view put it away again.
 */
export const useSecondarySidebarStore = create<SecondarySidebarState>()(
  persist(
    (set) => ({
      open: false,
      setOpen: (open) => set((current) => (current.open === open ? current : { open })),
    }),
    {
      name: 'cairnly:renderer:secondary-sidebar:v1',
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({ open: state.open }),
    },
  ),
);
