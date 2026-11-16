import type { GitWorktree, WorktreeCreateRequest, WorktreeRemoveRequest } from '../../../shared/git-types.js';
import type { RuntimeGitTransport } from './runtime.js';
import type { GitTarget } from './types.js';

export class GitWorktreeService {
  constructor(private readonly runtime: RuntimeGitTransport) {}
  async list(target: GitTarget): Promise<GitWorktree[]> {
    return (await this.runtime.client(target)).worktrees();
  }
  async create(target: GitTarget, request: WorktreeCreateRequest): Promise<GitWorktree> {
    return (await this.runtime.client(target)).createWorktree(request);
  }
  async remove(target: GitTarget, request: WorktreeRemoveRequest): Promise<void> {
    return (await this.runtime.client(target)).removeWorktree(request);
  }
}
