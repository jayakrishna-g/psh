import type { RuntimeRepositoryIdentity } from 'cairnly-runtime-bindings/git';

export type GitlabCloneWorkspace = {
  workspaceId: string;
  workspaceRoot: string;
  gitIdentity?: Pick<RuntimeRepositoryIdentity, 'remotes'> & Partial<Pick<RuntimeRepositoryIdentity, 'isWorktree'>> | null;
};

export type ClonedGitlabProject = {
  workspaceId: string;
  workspaceRoot: string;
};

export function indexClonedGitlabProjects(
  workspaces: GitlabCloneWorkspace[],
  configuredGitlabUrl: string,
): Map<string, ClonedGitlabProject> {
  const projects = new Map<string, ClonedGitlabProject>();
  let configured: URL;
  let basePath: string;
  try {
    configured = new URL(configuredGitlabUrl);
    basePath = decodeURIComponent(configured.pathname).replace(/^\/+|\/+$/g, '');
  } catch { return projects; }
  const host = configured.host.toLowerCase();
  // The Runtime normalizes remotes. This maps HTTP paths under a self-hosted
  // GitLab prefix to the project paths returned by its project API.
  const ordered = [...workspaces].sort((a, b) => Number(Boolean(a.gitIdentity?.isWorktree)) - Number(Boolean(b.gitIdentity?.isWorktree)));
  for (const workspace of ordered) {
    for (const remote of workspace.gitIdentity?.remotes ?? []) {
      let project = remote.projectPath;
      if (basePath && /^https?:/.test(remote.url)) {
        if (!project.startsWith(`${basePath}/`)) continue;
        project = project.slice(basePath.length + 1);
      }
      if (
        remote.host.toLocaleLowerCase('en-US') === host &&
        !projects.has(project)
      ) {
        projects.set(project, {
          workspaceId: workspace.workspaceId,
          workspaceRoot: workspace.workspaceRoot,
        });
      }
    }
  }
  return projects;
}

export function gitlabProjectInitial(projectName: string): string {
  return projectName.trim().charAt(0).toLocaleUpperCase() || '?';
}

export function proposedClonePath(
  cloneRoot: string,
  projectPath: string,
): string {
  const root = cloneRoot.trim().replace(/\/+$/, '');
  return root ? `${root}/${projectPath}` : projectPath;
}
