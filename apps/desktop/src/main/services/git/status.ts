import type { BranchInfo, GitDiffStats, GitStatus } from '../../../shared/git-types.js';
import type { RuntimeGitTransport } from './runtime.js';
import type { GitTarget } from './types.js';

export class GitStatusReader {
  constructor(private readonly runtime: RuntimeGitTransport) {}

  async status(target: GitTarget): Promise<GitStatus> {
    return (await this.runtime.client(target)).status();
  }
  async statusStrict(target: GitTarget): Promise<GitStatus> {
    return (await this.runtime.client(target)).status(true);
  }
  async diffStats(target: GitTarget): Promise<GitDiffStats> {
    return (await this.status(target)).diffStats ?? { additions: 0, deletions: 0 };
  }
  async branchInfo(target: GitTarget): Promise<BranchInfo> {
    const status = await this.status(target);
    return { branch: status.branch, upstream: status.upstream ?? null,
      ahead: status.ahead ?? 0, behind: status.behind ?? 0 };
  }
}
