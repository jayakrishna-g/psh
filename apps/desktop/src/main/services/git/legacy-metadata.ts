import type { LegacyWorktreeDescriptor, RuntimeGitClient } from 'cairnly-runtime-bindings/git';
import type { StoredWorkspace } from '../../config/store.js';

type Store = {
  get(key: 'workspaces'): StoredWorkspace[];
  set(key: 'workspaces', value: StoredWorkspace[]): void;
};

/** Electron fields retained only until Runtime acknowledges the legacy import. */
function legacyDescriptor(workspace: StoredWorkspace | undefined): LegacyWorktreeDescriptor | null {
  if (workspace?.kind === 'local' && workspace.worktreeMetadataSource === 'runtime') return null;
  const value = workspace?.worktree;
  if (!value) return null;
  return {
    sourceWorkspaceId: value.sourceWorkspaceId, sourceWorkspaceRoot: value.sourceWorkspaceRoot,
    gitCommonDir: value.gitCommonDir, path: value.path, branch: value.branch, baseRef: value.baseRef,
  };
}

/** Public navigation records never expose persisted Git identity or provenance. */
export function navigationRecord<T extends object>(workspace: T): Omit<T, 'worktree' | 'gitIdentity' | 'worktreeMetadataSource'> {
  const { worktree: _worktree, gitIdentity: _identity, ...record } = workspace as T & {
    worktree?: unknown; gitIdentity?: unknown; worktreeMetadataSource?: unknown;
  };
  delete record.worktreeMetadataSource;
  return record as Omit<T, 'worktree' | 'gitIdentity' | 'worktreeMetadataSource'>;
}

export class LegacyGitMetadataMigration {
  private readonly pending = new Map<string, Promise<void>>();
  constructor(private readonly store: Store) {}

  async migrate(client: RuntimeGitClient): Promise<void> {
    const key = JSON.stringify([client.runtimeUrl, client.workspaceId]);
    const existing = this.pending.get(key);
    if (existing) return existing;
    const operation = this.import(client);
    this.pending.set(key, operation);
    try { await operation; } finally { this.pending.delete(key); }
  }

  private async import(client: RuntimeGitClient): Promise<void> {
    const workspace = this.store.get('workspaces').find((item) => item.id === client.workspaceId);
    if (!workspace) return;
    const legacy = legacyDescriptor(workspace);
    if (legacy) {
      const response = await client.adoptWorktreeMetadata(legacy);
      if (!['adopted', 'already_owned', 'obsolete'].includes(response.status)) {
        throw new Error('Runtime did not acknowledge the worktree metadata import.');
      }
    }
    // Read again after the request. Never overwrite navigation edits or a new
    // descriptor saved while the import was in flight. Failure leaves it intact.
    const current = this.store.get('workspaces');
    let changed = false;
    const next = current.map((item) => {
      if (item.id !== client.workspaceId || JSON.stringify(legacyDescriptor(item)) !== JSON.stringify(legacy)) return item;
      if (item.kind === 'local' && item.worktreeMetadataSource === 'runtime') {
        // This is a copy of already-owned Runtime provenance for the recycle
        // bin, not a legacy import. Live Git UI continues to read Runtime.
        if (!('gitIdentity' in item)) return item;
        changed = true;
        const record = { ...item };
        delete record.gitIdentity;
        return record;
      }
      if (!('worktree' in item) && !('gitIdentity' in item)) return item;
      changed = true;
      return navigationRecord(item) as StoredWorkspace;
    });
    if (changed) this.store.set('workspaces', next);
  }
}
