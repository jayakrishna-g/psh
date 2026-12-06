import type { LegacyWorktreeDescriptor } from 'cairnly-runtime-bindings/git';
import type { WorkspaceAppearance } from '../../shared/workspace-appearance.js';

export type ManagerWorkspaceMetadata = {
  worktree?: LegacyWorktreeDescriptor | null;
  appearance?: WorkspaceAppearance | null;
};

export type ManagerWorkspaceChange = {
  id: string; workspace_root: string; name: string; deleted: boolean; updated_at: string;
} & ManagerWorkspaceMetadata;

type Ports = {
  list(): Array<{ id: string; label?: string | null; updated_at?: string | null }>;
  removed(): Array<{ id: string; removed_at: string }>;
  attach(id: string, root: string, name: string, navigationUpdatedAt: string, metadata: ManagerWorkspaceMetadata): Promise<void>;
  restore(id: string, navigationUpdatedAt: string): Promise<unknown>;
  rename(id: string, name: string): Promise<unknown>;
  forget(id: string, archivedAt: string): Promise<unknown>;
  archiveUnlisted(change: ManagerWorkspaceChange): Promise<unknown>;
  isCurrent?(): boolean;
  onError?(change: ManagerWorkspaceChange, error: unknown): void;
};

/** Replay durable manager changes without taking focus or undoing newer user edits. */
export async function reconcileManagerNavigation(changes: ManagerWorkspaceChange[], ports: Ports): Promise<boolean> {
  let changed = false;
  for (const change of [...changes].sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at))) {
    if (ports.isCurrent && !ports.isCurrent()) break;
    try {
      const existing = ports.list().find(item => item.id === change.id);
      const removed = ports.removed().find(item => item.id === change.id);
      if (existing && Date.parse(existing.updated_at ?? '') >= Date.parse(change.updated_at)) continue;
      if (removed && Date.parse(removed.removed_at) >= Date.parse(change.updated_at)) continue;
      if (change.deleted) {
        if (existing) { await ports.forget(change.id, change.updated_at); changed = true; }
        else if (!removed) { await ports.archiveUnlisted(change); changed = true; }
      } else if (!existing && removed) {
        await ports.restore(change.id, change.updated_at);
        changed = true;
      } else if (!existing) {
        await ports.attach(change.id, change.workspace_root, change.name, change.updated_at, change);
        changed = true;
      } else if (existing.label !== change.name) {
        await ports.rename(change.id, change.name);
        changed = true;
      }
    } catch (error) {
      if (ports.isCurrent && !ports.isCurrent()) break;
      ports.onError?.(change, error);
    }
  }
  return changed;
}
