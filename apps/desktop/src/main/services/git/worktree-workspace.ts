import type { WorkspaceSummary } from 'cairnly-runtime-bindings/types';
import { RuntimeGitClient } from 'cairnly-runtime-bindings/git';
import type { CreateWorktreeWorkspaceRequest } from '../../../shared/git-types.js';
import type { WorkspaceAppearance } from '../../../shared/workspace-appearance.js';
import type { ProjectSettingsWriter } from '../project-settings.js';
import type { SpaceRuntimeOwner } from '../../../shared/space-types.js';
import type { StoredRemoteWorkspace, StoredWorkspace } from '../../config/store.js';
import type { Orchestrator } from '../../workspaces/orchestrator.js';
import type { SSHService } from '../../ssh/service.js';
import { buildRemoteHostId } from '../../ssh/host-connection.js';
import type { RuntimeHostGitTransport } from './runtime.js';

type OrchestratorPort = Pick<Orchestrator, 'getWorkspaceManager' | 'listLocalWorkspaces' | 'attachLocalWorkspace' | 'updateLocalWorkspace'>;

/**
 * Runtime owns the transaction; Electron only attaches its navigation record.
 *
 * A worktree always imports its project's settings: Runtime copies the
 * source's settings.json into the new workspace, and Desktop's record takes
 * the source's look. The worktree keeps its own name.
 */
export class WorktreeWorkspaceLifecycle {
  constructor(
    private readonly orchestrator: OrchestratorPort,
    private readonly runtime: RuntimeHostGitTransport,
    private readonly remotes: Pick<SSHService, 'addWorkspace' | 'updateWorkspace'>,
    private readonly onWarning: (message: string) => void = console.warn,
    private readonly projectSettings?: ProjectSettingsWriter,
  ) {}

  async create(sourceWorkspaceId: string, request: CreateWorktreeWorkspaceRequest, owner: SpaceRuntimeOwner): Promise<WorkspaceSummary | StoredRemoteWorkspace> {
    const manager = this.orchestrator.getWorkspaceManager();
    const source = manager.getLocalWorkspaceById(sourceWorkspaceId) ?? manager.getRemoteWorkspaceById(sourceWorkspaceId);
    if (!source) throw new Error('Source workspace was not found.');
    const hostId = source.kind === 'ssh' ? buildRemoteHostId(source) : undefined;
    const { client, isCurrent } = await this.runtime.ownedClient(owner, hostId);
    if (!isCurrent()) throw new Error('Worktree creation target was superseded.');
    const appearance = source.appearance ?? null;
    // Runtime imports the source's settings.json; preserve its current look.
    await this.projectSettings?.write(sourceWorkspaceId, { label: source.label, appearance });
    if (!isCurrent()) throw new Error('Worktree creation target was superseded.');
    const result = await new RuntimeGitClient(client.runtimeUrl, sourceWorkspaceId).createWorktreeWorkspace(request);
    for (const warning of result.warnings) this.onWarning(warning);
    let created: WorkspaceSummary | StoredRemoteWorkspace;
    try {
      created = await this.attachRecord(
        source, result.workspaceRoot, request.workspaceName, client.runtimeUrl, isCurrent,
        'Worktree creation target was superseded.', result.worktree,
      );
    } catch (error) {
      // A failed Electron attach does not undo an already committed Runtime
      // workspace. The catalog retains its identity for recovery/reopening.
      throw new Error(`Worktree was created at ${result.workspaceRoot}, but Desktop could not open it. Reopen that folder to attach it.`, { cause: error });
    }
    const imported = await this.importLook(source.kind, created, appearance);
    void this.projectSettings?.write(created.id, { label: request.workspaceName, appearance });
    return imported;
  }

  /**
   * Adopt a worktree the Runtime already made as a project of this Space.
   *
   * The same navigation record `create` attaches, for the case where Runtime
   * owned the whole transaction and Desktop was never involved: a scheduled
   * task makes its checkout on its own, during an unattended run. Until the
   * folder is a project, the chat dock does not own a route into that
   * workspace and prunes any panel for it, so the run's chat could not be
   * opened at all.
   *
   * Safe to call for a folder already attached: the Runtime resolves a folder
   * to its one workspace row and leaves a worktree row's identity alone, so
   * this returns the same id the run's chat is in rather than a second
   * project beside it.
   */
  async attach(
    sourceWorkspaceId: string,
    workspaceRoot: string,
    label: string,
    owner: SpaceRuntimeOwner,
  ): Promise<WorkspaceSummary | StoredRemoteWorkspace> {
    if (!workspaceRoot.trim() || workspaceRoot.includes('\0') || !label.trim()) {
      throw new Error('A checkout folder and project name are required.');
    }
    const manager = this.orchestrator.getWorkspaceManager();
    const source = manager.getLocalWorkspaceById(sourceWorkspaceId) ?? manager.getRemoteWorkspaceById(sourceWorkspaceId);
    if (!source) throw new Error('Source workspace was not found.');
    const hostId = source.kind === 'ssh' ? buildRemoteHostId(source) : undefined;
    const { client, isCurrent } = await this.runtime.ownedClient(owner, hostId);
    const superseded = 'Worktree attachment target was superseded.';
    if (!isCurrent()) throw new Error(superseded);
    const attached = await this.attachRecord(
      source, workspaceRoot, label.trim(), client.runtimeUrl, isCurrent, superseded,
    );
    // The project wears its source's look, as a created worktree does.
    return this.importLook(source.kind, attached, source.appearance ?? null);
  }

  /** The navigation record itself: an SSH workspace, or a local attachment. */
  private async attachRecord(
    source: StoredWorkspace,
    workspaceRoot: string,
    label: string,
    runtimeUrl: string,
    isCurrent: () => boolean,
    superseded: string,
    worktree?: WorkspaceSummary['worktree'],
  ): Promise<WorkspaceSummary | StoredRemoteWorkspace> {
    if (!isCurrent()) throw new Error(superseded);
    if (source.kind === 'ssh') {
      const created = await this.remotes.addWorkspace({
        label, host: source.host, user: source.user, port: source.port,
        remoteRoot: workspaceRoot, identityFile: source.identityFile, configAlias: source.configAlias,
      }, { shouldPersist: isCurrent });
      if (!isCurrent()) throw new Error(superseded);
      return created;
    }
    const attached = await this.orchestrator.attachLocalWorkspace(workspaceRoot, runtimeUrl, label, isCurrent);
    if (!isCurrent()) throw new Error(superseded);
    const workspace = this.orchestrator.listLocalWorkspaces().find((item) => item.id === attached.workspaceId);
    if (!workspace) throw new Error('Desktop workspace attachment was not found.');
    return worktree === undefined ? workspace : { ...workspace, worktree };
  }

  /** The new worktree wears its project's look; it never fails the creation. */
  private async importLook(
    kind: 'local' | 'ssh',
    created: WorkspaceSummary | StoredRemoteWorkspace,
    appearance: WorkspaceAppearance | null,
  ): Promise<WorkspaceSummary | StoredRemoteWorkspace> {
    if (!appearance) return created;
    try {
      if (kind === 'ssh') return this.remotes.updateWorkspace(created.id, { appearance });
      await this.orchestrator.updateLocalWorkspace(created.id, { appearance });
      return { ...created, appearance };
    } catch (error) {
      this.onWarning(`Worktree ${created.id} was created without its project's look: ${String(error)}`);
      return created;
    }
  }
}
