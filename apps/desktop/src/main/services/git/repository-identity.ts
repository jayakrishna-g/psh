import { RuntimeRepositoriesClient } from 'cairnly-runtime-bindings/git';
import type { RuntimeGitClient, RuntimeRepositoryIdentity } from 'cairnly-runtime-bindings/git';
import type { WorkspaceRepositoryState } from '../../../shared/workspace-types.js';
import type { RuntimeGitTransport } from './runtime.js';

/** Live Runtime data only. React Query owns freshness and offline display. */
export class WorkspaceRepositoryIdentityService {
  constructor(
    private readonly runtime: RuntimeGitTransport,
    private readonly migrateLegacy?: (client: RuntimeGitClient) => Promise<void>,
  ) {}

  async refresh(workspaceId: string): Promise<RuntimeRepositoryIdentity | null> {
    return (await this.runtime.client({ workspaceId })).identity();
  }

  async statesMany(workspaceIds: string[]): Promise<Record<string, WorkspaceRepositoryState>> {
    if (!Array.isArray(workspaceIds) || workspaceIds.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('Expected an array of non-empty string workspace IDs.');
    }
    const ids = [...new Set(workspaceIds)];
    if (ids.length > 1000) throw new Error('Too many workspaces requested.');
    const groups = new Map<string, string[]>();
    const result: Record<string, WorkspaceRepositoryState> = {};
    const failed = (id: string, error: unknown, runtimeUrl: string | null = null) => {
      result[id] = {
        workspaceId: id, workspaceRoot: '', runtimeUrl, identity: null, worktree: null,
        error: error instanceof Error ? error.message : 'Repository unavailable.',
      };
    };
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const id = ids[next++]!;
        try {
          const client = await this.runtime.client({ workspaceId: id });
          await this.migrateLegacy?.(client);
          const group = groups.get(client.runtimeUrl) ?? [];
          group.push(id);
          groups.set(client.runtimeUrl, group);
        } catch (error) { failed(id, error); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
    await Promise.all([...groups].map(async ([runtimeUrl, workspaceIds]) => {
      try {
        const catalog = await new RuntimeRepositoriesClient(runtimeUrl).catalog(workspaceIds);
        for (const id of workspaceIds) {
          const state = catalog.workspaces.find((item) => item.workspaceId === id);
          if (!state) failed(id, new Error('Workspace missing from Runtime catalog.'), runtimeUrl);
          else result[id] = { ...state, worktree: state.worktree ?? null, runtimeUrl };
        }
      } catch (error) {
        for (const id of workspaceIds) failed(id, error, runtimeUrl);
      }
    }));
    return result;
  }

  /** Actionable MR matching requires a complete, fresh answer, never fallback. */
  async refreshMany(workspaceIds: string[]): Promise<Record<string, RuntimeRepositoryIdentity | null>> {
    const states = await this.statesMany(workspaceIds);
    const result: Record<string, RuntimeRepositoryIdentity | null> = {};
    for (const [id, state] of Object.entries(states)) {
      if (state.error) throw new Error(state.error);
      result[id] = state.identity;
    }
    return result;
  }
}
