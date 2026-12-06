import { runtimeJson, runtimeResponse } from '../runtime-api/api.js';
import type {
  GitLabStatus, GitMergeRequestRequest, WorktreeCreateRequest, WorktreeRemoveRequest, CreateWorktreeWorkspaceRequest, RuntimeWorktreeWorkspaceResult, GitWorktree,
  BranchList, GitCommit, GitCommitRequest, GitDiscardFile, GitFilePatch,
  GitPatchSummary, GitPushRequest, GitStatus, RuntimeRepositoryIdentity, GitRepositoryDiscoveryOptions,
} from './git-types.js';

export type * from './git-types.js';

/** Host-bound domain API. Desktop resolves a fresh session before each operation. */
export class RuntimeGitClient {
  constructor(readonly runtimeUrl: string, readonly workspaceId: string, readonly repositoryPath = '.') {}

  private path(operation: string, params: Record<string, string | string[] | number | boolean | undefined> = {}): string {
    const query = new URLSearchParams();
    if (this.repositoryPath !== '.') query.set('repositoryPath', this.repositoryPath);
    for (const [key, value] of Object.entries(params)) {
      if (Array.isArray(value)) value.forEach(item => query.append(key, item));
      else if (value !== undefined) query.set(key, String(value));
    }
    return `/api/workspaces/${encodeURIComponent(this.workspaceId)}/git/${operation}?${query}`;
  }

  private async post<T = void>(operation: string, body: unknown, timeout = 180_000): Promise<T> {
    // Mutations are never retried automatically; network operations may run for
    // longer than the standard metadata request timeout.
    const response = await runtimeResponse(this.runtimeUrl, this.path(operation), {
      method: 'POST', json: body, timeout, retry: 0,
    });
    return response.status === 204 ? undefined as T : response.json() as Promise<T>;
  }

  ship(request: import('./git-types.js').GitShipRequest): Promise<import('./git-types.js').GitShipResult> {
    return this.post('ship', request, 300_000);
  }

  gitlabStatus(): Promise<GitLabStatus> {
    return runtimeJson(this.runtimeUrl, this.path('gitlab/status'));
  }
  createMergeRequest(request: GitMergeRequestRequest): Promise<{ url?: string; output: string }> {
    return this.post('gitlab/merge-requests', request);
  }

  worktrees(): Promise<GitWorktree[]> {
    return runtimeJson(this.runtimeUrl, this.path('worktrees'));
  }
  createWorktree(request: WorktreeCreateRequest): Promise<GitWorktree> {
    return this.post('worktrees', request);
  }
  removeWorktree(request: WorktreeRemoveRequest): Promise<void> {
    return this.post('worktrees/remove', request);
  }
  createWorktreeWorkspace(request: CreateWorktreeWorkspaceRequest): Promise<RuntimeWorktreeWorkspaceResult> {
    return this.post('worktree-workspaces', request);
  }

  adoptWorktreeMetadata(legacy: import('./git-types.js').LegacyWorktreeDescriptor): Promise<import('./git-types.js').WorktreeMetadataAdoption> {
    return this.post('worktree-metadata/adopt', legacy);
  }

  capabilities(): Promise<{ version: number; isRepository: boolean; mutationLock: string }> {
    return runtimeJson(this.runtimeUrl, this.path('capabilities'));
  }
  identity(): Promise<RuntimeRepositoryIdentity | null> {
    return runtimeJson(this.runtimeUrl, this.path('identity'));
  }
  status(includeIgnored = false): Promise<GitStatus> {
    return runtimeJson(this.runtimeUrl, this.path('status', { includeIgnored }));
  }
  branches(): Promise<BranchList> {
    return runtimeJson(this.runtimeUrl, this.path('branches'));
  }
  log(count = 10): Promise<GitCommit[]> {
    return runtimeJson(this.runtimeUrl, this.path('log', { count }));
  }
  repositories(options: GitRepositoryDiscoveryOptions = {}): Promise<import('./git-types.js').WorkspaceGitRepositories> {
    // An empty repeated query parameter explicitly clears the default exclusions.
    const ignoredFolders = options.ignoredFolders?.length === 0 ? [''] : options.ignoredFolders;
    return runtimeJson(this.runtimeUrl, this.path('repositories', { ...options, ignoredFolders }));
  }
  graph(count = 100, skip = 0, scope: "auto" | "all" = "auto"): Promise<import('./git-types.js').GitGraphPage> {
    return runtimeJson(this.runtimeUrl, this.path('graph', { count, skip, scope }));
  }
  filePatch(path: string, status: string, fullContext = false, comparisonRef = 'HEAD', area?: 'all' | 'staged' | 'unstaged'): Promise<GitFilePatch> {
    return runtimeJson(this.runtimeUrl, this.path('file-patch', { path, status, fullContext, comparisonRef, area }));
  }
  commitFiles(commit: string): Promise<import('./git-types.js').GitCommitFile[]> {
    return runtimeJson(this.runtimeUrl, this.path('commit-files', { commit }));
  }
  commitPatch(commit: string, path?: string): Promise<GitPatchSummary> {
    return runtimeJson(this.runtimeUrl, this.path('commit-patch', { commit, path }));
  }
  allChangesPatch(): Promise<GitPatchSummary> {
    return runtimeJson(this.runtimeUrl, this.path('all-changes-patch'));
  }
  stage(files: string[]): Promise<void> { return this.post('stage', { files }); }
  unstage(files: string[]): Promise<void> { return this.post('unstage', { files }); }
  discard(files: GitDiscardFile[], area?: 'all' | 'unstaged'): Promise<void> { return this.post('discard', { files, ...(area ? { area } : {}) }); }
  stageHunk(patch: string, reverse = false): Promise<void> { return this.post('hunk', { patch, reverse }); }
  async commit(request: GitCommitRequest): Promise<string> {
    return (await this.post<{ commitSha: string }>('commit', request)).commitSha;
  }
  checkout(branch: string): Promise<void> { return this.post('checkout', { branch }); }
  createBranch(branch: string, baseRef = 'HEAD', checkout = false): Promise<void> { return this.post('branches', { branch, baseRef, checkout }); }
  push(request: GitPushRequest = {}): Promise<void> { return this.post('push', request); }
  fetchRemote(remote = 'origin'): Promise<void> { return this.post('fetch', { remote }); }
  pull(): Promise<void> { return this.post('pull', {}); }
}

/** Repository discovery before choosing a particular clone/worktree. */
export class RuntimeRepositoriesClient {
  constructor(readonly runtimeUrl: string) {}

  private async checkoutRequest<T>(path: string, body: unknown, timeout: number): Promise<T> {
    const response = await runtimeResponse(this.runtimeUrl, `/api/git/mr-checkouts${path}`, {
      method: 'POST', json: body, timeout, retry: 0,
    });
    return response.status === 204 ? undefined as T : response.json() as Promise<T>;
  }
  startCheckout(request: import('./git-types.js').GitMrCheckoutRequest): Promise<import('./git-types.js').GitMrCheckoutResult> {
    return this.checkoutRequest('', request, 1_200_000);
  }
  checkouts(request: import('./git-types.js').GitMrCheckoutListRequest = {}): Promise<import('./git-types.js').GitMrCheckoutLocation[]> {
    return this.checkoutRequest('/list', request, 60_000);
  }
  removeCheckout(request: import('./git-types.js').GitMrCheckoutRemoveRequest): Promise<void> {
    return this.checkoutRequest('/remove', request, 180_000);
  }


  /** A worktree Cairnly made, by its path: what removing it would lose. */
  async managedWorktreeStatus(path: string): Promise<import('./git-types.js').RuntimeManagedWorktreeStatus> {
    const response = await runtimeResponse(this.runtimeUrl, '/api/git/managed-worktrees/status', {
      method: 'POST', json: { path }, timeout: 120_000, retry: 0,
    });
    return response.json();
  }

  /**
   * Removes a worktree Cairnly made; its branch stays. `force` also removes
   * changes and ignored files, which are lost; `stopAgents` stops agents
   * working in projects there (without it, the runtime refuses while they work).
   */
  async removeManagedWorktree(path: string, options: { force?: boolean; stopAgents?: boolean } = {}): Promise<void> {
    await runtimeResponse(this.runtimeUrl, '/api/git/managed-worktrees/remove', {
      method: 'POST',
      json: { path, force: options.force ?? false, stopAgents: options.stopAgents ?? false },
      timeout: 300_000,
      retry: 0,
    });
  }

  async clone(request: import('./git-types.js').GitLabCloneRequest): Promise<import('./git-types.js').RuntimeCloneResult> {
    const response = await runtimeResponse(this.runtimeUrl, '/api/git/clone', {
      method: 'POST', json: request, timeout: 660_000, retry: 0,
    });
    return response.json();
  }

  async catalog(workspaceIds?: string[]): Promise<import('./git-types.js').RuntimeRepositoryCatalog> {
    const response = await runtimeResponse(this.runtimeUrl, '/api/git/repositories', {
      method: 'POST', json: { workspaceIds }, timeout: 60_000, retry: 0,
    });
    return response.json();
  }
}
