import { create } from 'zustand';

/** Where the Add project dialog stands: the chooser, or one of its flows. */
export type AddProjectDialogStep = 'workspace' | 'exploration' | 'gitlab' | 'local' | 'ssh';

type AddProjectDialogState = {
  open: boolean;
  step: AddProjectDialogStep;
  /** The remote Space an SSH project is added to. */
  spaceId: string | null;
  show: (step?: AddProjectDialogStep, spaceId?: string | null) => void;
  setStep: (step: AddProjectDialogStep, spaceId?: string | null) => void;
  close: () => void;
};

/**
 * Adding a project is one dialog over whatever is on screen. Every entry point
 * (the sidebar, New Chat's project picker, the MR investigation dialog) opens
 * it here rather than navigating away to a page.
 */
export const useAddProjectDialog = create<AddProjectDialogState>((set) => ({
  open: false,
  step: 'workspace',
  spaceId: null,
  show: (step = 'workspace', spaceId = null) => set({ open: true, step, spaceId }),
  setStep: (step, spaceId) => set((state) => ({
    step,
    spaceId: spaceId === undefined ? state.spaceId : spaceId,
  })),
  close: () => set({ open: false }),
}));

export function openAddProjectDialog(step?: AddProjectDialogStep, spaceId?: string | null): void {
  useAddProjectDialog.getState().show(step, spaceId);
}
