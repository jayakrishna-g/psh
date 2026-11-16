import type { WorkspaceRepositoryState } from '@shared/workspace-types';

/** Ignore an IPC answer that resolved to another endpoint during reconnect. */
export function repositoryStateFor(
  states: Record<string, WorkspaceRepositoryState> | undefined,
  workspaceId: string,
  runtimeUrl: string | null,
): WorkspaceRepositoryState | null {
  if (!runtimeUrl) return null;
  const state = states?.[workspaceId];
  if (!state) return null;
  if (state.runtimeUrl === null && state.error) return { ...state, identity: null, worktree: null };
  if (state.runtimeUrl?.replace(/\/+$/, '') !== runtimeUrl.replace(/\/+$/, '')) return null;
  return state.error ? { ...state, identity: null, worktree: null } : state;
}

/** Whether a workspace is a Git repository, or `null` while that is unknown.
 *
 * Two different things are unknown and must not read as "no". The inspection
 * may not have answered yet, and it may have answered with a failure -- git
 * missing, a timeout, a folder it could not read. A failure arrives as an
 * error with no identity, which is indistinguishable from a plain folder, and
 * calling it "not a repository" is a silent no: the panel hides the worktree
 * toggle, and the next save sends `worktree_enabled: false`, giving up a
 * setting nobody touched and sending the task's runs back into the project
 * folder. `settled` is whether the query itself succeeded, which is the only
 * way to tell a plain folder from one not looked at yet.
 */
export function isGitRepository(
  state: WorkspaceRepositoryState | null,
  settled: boolean,
): boolean | null {
  if (!state) return settled ? false : null;
  if (state.error) return null;
  return Boolean(state.identity);
}
