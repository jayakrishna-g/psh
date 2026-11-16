import type { GitLabStatus, GitMergeRequestRequest } from '../../../shared/git-types.js';
import type { RuntimeGitTransport } from './runtime.js';
import type { GitTarget } from './types.js';
export type { GitLabStatus };

export class GitLabMergeRequestService {
  constructor(private readonly runtime: RuntimeGitTransport) {}
  async status(target: GitTarget): Promise<GitLabStatus> {
    return (await this.runtime.client(target)).gitlabStatus();
  }
  async create(target: GitTarget, request: GitMergeRequestRequest): Promise<{ url?: string; output: string }> {
    return (await this.runtime.client(target)).createMergeRequest(request);
  }
}
