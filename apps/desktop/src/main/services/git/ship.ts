import type { GitPushRequest, GitShipRequest, GitShipResult, GitTarget } from './types.js';
import type { RuntimeGitTransport } from './runtime.js';

export class GitShipService {
  constructor(private readonly runtime: RuntimeGitTransport) {}

  async push(target: GitTarget, request: GitPushRequest = {}): Promise<void> {
    await (await this.runtime.client(target)).push(request);
  }

  async run(target: GitTarget, request: GitShipRequest): Promise<GitShipResult> {
    return (await this.runtime.client(target)).ship(request);
  }
}
