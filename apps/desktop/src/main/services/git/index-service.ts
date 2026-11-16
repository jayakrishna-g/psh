import type { GitCommitRequest, GitDiscardFile } from '../../../shared/git-types.js';
import type { RuntimeGitTransport } from './runtime.js';
import type { GitTarget } from './types.js';

export class GitIndexService {
  constructor(private readonly runtime: RuntimeGitTransport) {}
  async stage(target: GitTarget, files: string[]): Promise<void> {
    return (await this.runtime.client(target)).stage(files);
  }
  async unstage(target: GitTarget, files: string[]): Promise<void> {
    return (await this.runtime.client(target)).unstage(files);
  }
  async discard(target: GitTarget, files: GitDiscardFile[]): Promise<void> {
    return (await this.runtime.client(target)).discard(files);
  }
  async stageHunk(target: GitTarget, patch: string): Promise<void> {
    return (await this.runtime.client(target)).stageHunk(patch);
  }
  async unstageHunk(target: GitTarget, patch: string): Promise<void> {
    return (await this.runtime.client(target)).stageHunk(patch, true);
  }
  async commit(target: GitTarget, request: GitCommitRequest): Promise<string> {
    return (await this.runtime.client(target)).commit(request);
  }
}
