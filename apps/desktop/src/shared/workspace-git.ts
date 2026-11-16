import type { WorkspaceGitRemote } from './workspace-types.js';

function canonicalProjectPath(pathname: string): string {
  const decoded = (() => {
    try {
      return decodeURIComponent(pathname);
    } catch {
      return pathname;
    }
  })();
  return decoded
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
}

/** Parse and sanitize a network Git remote for durable workspace storage. */
export function normalizeWorkspaceGitRemote(
  name: string,
  rawUrl: string,
): WorkspaceGitRemote | null {
  const remoteName = name.trim();
  const value = rawUrl.trim();
  if (!remoteName || !value) return null;

  // SCP-like SSH syntax: git@example.com:group/project.git
  const scp = value.match(/^(?:([^@/:\s]+)@)?([^/:\s]+):(.+)$/);
  if (scp && !value.includes('://')) {
    const [, username, rawHost, rawPath] = scp;
    const host = rawHost!.toLocaleLowerCase('en-US');
    const projectPath = canonicalProjectPath(rawPath!);
    if (!host || !projectPath) return null;
    return {
      name: remoteName,
      url: `${username ? `${username}@` : ''}${host}:${projectPath}.git`,
      host,
      projectPath,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (!['http:', 'https:', 'ssh:', 'git:'].includes(parsed.protocol)) return null;
  const host = parsed.host.toLocaleLowerCase('en-US');
  const projectPath = canonicalProjectPath(parsed.pathname);
  if (!host || !projectPath) return null;

  // Credentials can contain a GitLab PAT. Remove both fields before the URL
  // crosses the main-process persistence boundary.
  parsed.username = '';
  parsed.password = '';
  parsed.pathname = `/${projectPath}.git`;
  parsed.search = '';
  parsed.hash = '';
  return {
    name: remoteName,
    url: parsed.toString(),
    host,
    projectPath,
  };
}

export function workspaceGitRemoteMatches(
  remote: Pick<WorkspaceGitRemote, 'host' | 'projectPath'>,
  candidate: Pick<WorkspaceGitRemote, 'host' | 'projectPath'>,
): boolean {
  return remote.host === candidate.host && remote.projectPath === candidate.projectPath;
}
