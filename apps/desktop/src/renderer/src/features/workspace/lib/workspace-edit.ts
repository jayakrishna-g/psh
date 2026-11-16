import {
  normalizeWorkspaceAppearance,
  workspaceAppearanceEquals,
  type WorkspaceAppearance,
  type WorkspaceEditPatch,
} from '@shared/workspace-appearance';

export type WorkspaceEditDraft = {
  label: string;
  appearance: WorkspaceAppearance;
};

export type WorkspaceEditSource = {
  label: string;
  appearance?: WorkspaceAppearance | null;
};

export function workspaceEditDraft(workspace: WorkspaceEditSource): WorkspaceEditDraft {
  return { label: workspace.label, appearance: { ...(workspace.appearance ?? {}) } };
}

/**
 * The smallest patch that turns `original` into `draft`, or null when
 * nothing would change. A blank name is never part of a patch: the dialog
 * blocks saving instead, so a stray clear cannot wipe the label.
 */
export function buildWorkspaceEditPatch(
  original: WorkspaceEditSource,
  draft: WorkspaceEditDraft,
): WorkspaceEditPatch | null {
  const patch: WorkspaceEditPatch = {};
  const label = draft.label.trim();
  if (label && label !== original.label) patch.label = label;

  const appearance = normalizeWorkspaceAppearance(draft.appearance) ?? null;
  if (!workspaceAppearanceEquals(original.appearance, appearance)) {
    patch.appearance = appearance;
  }
  return patch.label !== undefined || patch.appearance !== undefined ? patch : null;
}
