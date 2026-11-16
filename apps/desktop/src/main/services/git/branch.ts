import type { BranchList, GitCommit } from '../../../shared/git-types.js';
import type { RuntimeGitTransport } from './runtime.js';
import type { GitTarget } from './types.js';

export class GitBranchService {
  constructor(private readonly runtime: RuntimeGitTransport) {}
  async branches(target: GitTarget): Promise<BranchList> {
    return (await this.runtime.client(target)).branches();
  }
  async checkout(target: GitTarget, branch: string): Promise<void> {
    return (await this.runtime.client(target)).checkout(branch);
  }
  async create(target: GitTarget, branch: string, baseRef = 'HEAD'): Promise<void> {
    return (await this.runtime.client(target)).createBranch(branch, baseRef);
  }
  async log(target: GitTarget, count = 10): Promise<GitCommit[]> {
    return (await this.runtime.client(target)).log(count);
  }
}
