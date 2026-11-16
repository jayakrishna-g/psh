import type { GitFile } from "@shared/git-types";

/** Keep file actions on the index boundary represented by the active diff. */
export function sourceControlDiffContext(file: GitFile, comparisonRef: string) {
  const repository = file.repositoryPath;
  const workspacePath =
    repository && repository !== "."
      ? `${repository}/${file.path}`
      : file.workspacePath === undefined
        ? file.path
        : file.workspacePath;
  let fileAction: "stage" | "unstage" | undefined;
  if (comparisonRef === "HEAD") {
    if (file.area === "staged") fileAction = "unstage";
    else if (file.area === "unstaged") fileAction = "stage";
    else if (file.unstaged && !file.staged) fileAction = "stage";
    else if (file.staged && !file.unstaged) fileAction = "unstage";
  }
  const canRevert = comparisonRef === "HEAD" &&
    !file.conflicted && !file.old_path && file.status !== "R" &&
    (file.area === "unstaged" || (file.area === undefined && file.unstaged && !file.staged));
  return { workspacePath, fileAction, canRevert };
}
