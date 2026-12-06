import type { WorkspaceSummary } from 'cairnly-runtime-bindings/types';
import { normalizeWorkspaceGitRemote } from '@shared/workspace-git';
import type { MergeRequestSummary } from '../types';

type MrIdentity = Pick<MergeRequestSummary, 'project_id' | 'iid'> & Partial<Pick<MergeRequestSummary, 'http_url_to_repo' | 'web_url'>>;

export function mrChatKey(mr: MrIdentity, hostId?: string | null): string {
  const remote = normalizeWorkspaceGitRemote('origin', mr.http_url_to_repo || mr.web_url || '');
  const repository = remote ? `${remote.host}/${remote.projectPath}` : 'unresolved';
  return `${repository}!${mr.project_id}!${mr.iid}!${hostId || 'local'}`;
}

/**
 * A review's page without credentials, query or fragment (origin + path), or
 * null when its URL is not http(s). Numeric IDs are only unique within an
 * instance, so retained per-review state is keyed by this as well.
 */
export function reviewSourceIdentity(webUrl: string): string | null {
  try {
    const url = new URL(webUrl);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin + url.pathname.replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}

/** Runtime resolves the checkout; numeric folder names cannot identify a repository. */
export function findMrWorkspace<T extends Pick<WorkspaceSummary, 'workspace_root'>>(workspaces: T[], checkoutPath?: string | null): T | null {
  const path = checkoutPath?.replace(/\\/g, '/');
  if (!path) return null;
  return workspaces.find(workspace => workspace.workspace_root?.replace(/\\/g, '/') === path) ?? null;
}
