import type { GitFilePatch, GitPatchSummary } from '../../../shared/git-types.js';
import type { RuntimeGitTransport } from './runtime.js';
import type { GitTarget } from './types.js';

export class GitDiffReader {
  constructor(private readonly runtime: RuntimeGitTransport) {}
  async filePatch(target: GitTarget, path: string, status: string, fullContext: boolean, comparisonRef = 'HEAD'): Promise<string> {
    return (await this.filePatchInfo(target, path, status, fullContext, comparisonRef)).patch;
  }
  async filePatchInfo(target: GitTarget, path: string, status: string, fullContext: boolean, comparisonRef = 'HEAD'): Promise<GitFilePatch> {
    return (await this.runtime.client(target)).filePatch(path, status, fullContext, comparisonRef);
  }
  async allChangesPatch(target: GitTarget): Promise<GitPatchSummary> {
    return (await this.runtime.client(target)).allChangesPatch();
  }
}
