import type { RuntimeRepositoryIdentity } from 'cairnly-runtime-bindings/git';

type RepositoryNameSource = Pick<RuntimeRepositoryIdentity, 'remotes' | 'gitCommonDir' | 'root'>;

function lastSegment(path: string): string | null {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? null;
}

/**
 * What to call a workspace's repository: its origin project ("acme/ai_tools"
 * → "ai_tools"), else the folder that holds the shared .git, so a linked
 * worktree still answers with the repository's name rather than its own.
 */
export function repositoryDisplayName(identity: RepositoryNameSource | null | undefined): string | null {
  if (!identity) return null;
  const remote = identity.remotes.find((candidate) => candidate.name === 'origin') ?? identity.remotes[0];
  const fromRemote = remote ? lastSegment(remote.projectPath) : null;
  if (fromRemote) return fromRemote.replace(/\.git$/, '');
  const commonDir = identity.gitCommonDir.replace(/[\\/]+$/, '');
  const checkout = /[\\/]\.git$/.test(commonDir) ? commonDir.slice(0, -'.git'.length) : identity.root;
  return lastSegment(checkout);
}
