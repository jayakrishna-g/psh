import { updateProjectSettings } from 'cairnly-runtime-bindings/api';
import type { WorkspaceAppearance } from '../../shared/workspace-appearance.js';
import type { WorkspaceRuntimeResolver } from './filesystem/runtime.js';

/** What Desktop knows about a project, mirrored into its settings.json. */
export type ProjectSettingsSnapshot = {
  label: string;
  appearance?: WorkspaceAppearance | null;
};

export type ProjectSettingsWriter = {
  write(workspaceId: string, snapshot: ProjectSettingsSnapshot): Promise<unknown>;
};

/**
 * Keeps the runtime-owned `settings.json` (`<data dir>/workspaces/<id>/`)
 * in step with a project's name and look, so the document is complete for
 * whatever reads it later — project context, defaults, a worktree importing
 * its source's settings. Desktop's own record stays authoritative for the UI;
 * this is best effort: a disconnected host (never connected here) or an
 * older runtime without the endpoint only logs.
 */
export class ProjectSettingsSync implements ProjectSettingsWriter {
  /** Projects the backfill is done with this session: written, or refused. */
  private readonly settled = new Set<string>();
  private readonly pending = new Set<string>();

  constructor(
    private readonly resolveRuntime: WorkspaceRuntimeResolver,
    private readonly onWarning: (message: string, error?: unknown) => void = console.warn,
  ) {}

  /** Returns whether the runtime stored it. */
  async write(workspaceId: string, snapshot: ProjectSettingsSnapshot): Promise<boolean> {
    return (await this.attempt(workspaceId, snapshot)) === 'written';
  }

  /**
   * Dump each listed project's settings once per session, so projects added
   * before settings.json existed get theirs. Called whenever projects are
   * listed: one whose runtime isn't reachable yet is retried next time, one
   * that refused (e.g. an older runtime) is left alone until the next launch.
   */
  backfillOnce(workspaces: Iterable<{ id: string } & ProjectSettingsSnapshot>): void {
    for (const workspace of workspaces) {
      if (this.settled.has(workspace.id) || this.pending.has(workspace.id)) continue;
      this.pending.add(workspace.id);
      void this.attempt(workspace.id, workspace).finally(() => this.pending.delete(workspace.id));
    }
  }

  private async attempt(
    workspaceId: string,
    snapshot: ProjectSettingsSnapshot,
  ): Promise<'written' | 'offline' | 'failed'> {
    try {
      const session = await this.resolveRuntime(workspaceId);
      if (!session.connected || !session.runtimeUrl) return 'offline';
      await updateProjectSettings(session.runtimeUrl, workspaceId, {
        label: snapshot.label,
        // null clears the key: the default look is the absence of one.
        appearance: snapshot.appearance ?? null,
      });
      this.settled.add(workspaceId);
      return 'written';
    } catch (error) {
      this.settled.add(workspaceId);
      this.onWarning(`[project-settings] settings.json for ${workspaceId} was not updated`, error);
      return 'failed';
    }
  }
}

/** A writer bound to the orchestrator's read-only workspace sessions. */
export function projectSettingsSyncFor(
  orchestrator: { getWorkspaceSession(workspaceId: string): Promise<{ connected: boolean; runtimeUrl: string | null }> },
): ProjectSettingsSync {
  return new ProjectSettingsSync((workspaceId) => orchestrator.getWorkspaceSession(workspaceId));
}
