import type { WorkspaceAppearance } from "@shared/workspace-appearance";

export type WorkspacePickerOption = {
  isProjectless?: boolean;
  id: string;
  label: string;
  kind: "local" | "ssh";
  targetId: string;
  workspaceRoot: string;
  lastUsedAt: string;
  /** The icon and color chosen in Project settings, as the sidebar shows them. */
  appearance?: WorkspaceAppearance | null;
};

function workspaceRecencyValue(value: string): number {
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

export function compareWorkspaceRecency(
  left: WorkspacePickerOption,
  right: WorkspacePickerOption,
): number {
  const recencyDifference =
    workspaceRecencyValue(right.lastUsedAt) -
    workspaceRecencyValue(left.lastUsedAt);
  if (recencyDifference !== 0) return recencyDifference;
  return left.label.localeCompare(right.label, undefined, {
    sensitivity: "base",
  });
}

export function filterWorkspacePickerOptions(
  workspaceOptions: WorkspacePickerOption[],
  targetId: string,
  searchQuery: string,
): WorkspacePickerOption[] {
  const query = searchQuery.trim().toLocaleLowerCase();
  return workspaceOptions
    .filter((workspace) => {
      if (workspace.targetId !== targetId) return false;
      if (!query) return true;

      const label = workspace.label.toLocaleLowerCase();
      const workspaceRoot = workspace.workspaceRoot.toLocaleLowerCase();
      const workspaceRootWithoutLeadingSeparator = workspaceRoot.replace(
        /^[/\\]+/,
        "",
      );
      return (
        label.startsWith(query) ||
        workspaceRoot.startsWith(query) ||
        workspaceRootWithoutLeadingSeparator.startsWith(query)
      );
    })
    .sort(compareWorkspaceRecency);
}

export function findMostRecentWorkspace(
  workspaceOptions: WorkspacePickerOption[],
  targetId: string,
): WorkspacePickerOption | undefined {
  return filterWorkspacePickerOptions(workspaceOptions, targetId, "")[0];
}
