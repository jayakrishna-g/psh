import { EventEmitter } from 'node:events';
import * as handoffApi from 'zod-runtime-bindings/handoff';
import { HANDOFF_REVISION_HEADER, type HandoffPlan, type HandoffProjectInfo } from 'zod-runtime-bindings/handoff';
import type {
  HandoffEndpoint,
  HandoffPhase,
  HandoffPreflight,
  HandoffPreflightRequest,
  HandoffProgress,
  HandoffResult,
  HandoffStartRequest,
} from '../../../shared/handoff-types.js';
import type { SpaceSummary, SpacesSnapshot } from '../../../shared/space-types.js';
import type { StoredWorkspace } from '../../config/store.js';

export type HandoffRuntimeApi = Pick<typeof handoffApi,
  | 'describeHandoffProject'
  | 'planHandoffDestination'
  | 'exportHandoffFiles'
  | 'importHandoffFiles'
  | 'exportChatHandoff'
  | 'importChatHandoff'
  | 'completeChatHandoff'
  | 'findWorkspacesAt'>;

export type HandoffServiceDeps = {
  spaces: { getSnapshot(): SpacesSnapshot };
  workspaces: () => StoredWorkspace[];
  orchestrator: {
    captureWorkspaceAttachmentScope(kind: 'local' | 'ssh', accountId: string): () => boolean;
    attachLocalWorkspace(path: string, runtimeUrl: string, label: string, shouldPersist: () => boolean): Promise<{ workspaceId: string }>;
  };
  ssh: {
    addWorkspace(
      config: { label: string; host: string; user: string; port: number; remoteRoot: string; identityFile?: string; configAlias?: string },
      options: { shouldPersist: () => boolean },
    ): Promise<{ id: string }>;
  };
  runtime?: HandoffRuntimeApi;
  /** Minimum gap between transfer progress events. */
  progressIntervalMs?: number;
};

type ResolvedEndpoint = {
  space: SpaceSummary;
  runtimeUrl: string;
  isCurrent: () => boolean;
};

export class HandoffError extends Error {
  constructor(message: string, readonly phase?: HandoffPhase) {
    super(message);
    this.name = 'HandoffError';
  }
}

function describe(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function isMissingRoute(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404;
}

/**
 * Moves a Chat and its project between two Space Runtimes.
 *
 * The target Runtime decides where the project goes: the copy it already
 * keeps for that project, the project's original folder when it is coming
 * home, or a fresh copy in its own data folder. This service asks the source
 * for the project's identity and the target for that plan, streams the
 * archives between them, registers the folder in the target Space, and
 * finally records the move on the source Chat. It never reconnects a Space:
 * every step re-checks that both endpoints are the ones the user chose, so a
 * reconnect or account switch stops the hand-off.
 */
export class HandoffService extends EventEmitter {
  private readonly runtime: HandoffRuntimeApi;
  private readonly active = new Map<string, { controller: AbortController; chatId: string; cancellable: boolean }>();

  constructor(private readonly deps: HandoffServiceDeps) {
    super();
    this.runtime = deps.runtime ?? handoffApi;
  }

  override on(event: 'progress', listener: (progress: HandoffProgress) => void): this;
  override on(event: string, listener: (...args: never[]) => void): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  private resolve(accountId: string, endpoint: HandoffEndpoint, role: 'source' | 'target'): ResolvedEndpoint {
    const find = () => this.deps.spaces.getSnapshot().spaces.find((space) => space.id === endpoint.spaceId);
    const space = find();
    if (!space) throw new HandoffError(`The ${role} Space no longer exists.`);
    let accountIsCurrent: () => boolean;
    try {
      accountIsCurrent = this.deps.orchestrator.captureWorkspaceAttachmentScope(space.kind, accountId);
    } catch {
      throw new HandoffError('Your account changed. Sign in again and retry the hand-off.');
    }
    const isCurrent = () => {
      const live = find();
      return accountIsCurrent() && Boolean(live?.connected
        && live.runtimeUrl === endpoint.runtimeUrl && live.generation === endpoint.generation);
    };
    if (!isCurrent()) {
      throw new HandoffError(role === 'target'
        ? `${space.name} is not connected. Connect it and try again.`
        : `${space.name} reconnected. Reopen the hand-off and try again.`);
    }
    return { space, runtimeUrl: endpoint.runtimeUrl, isCurrent };
  }

  private sourceWorkspace(space: SpaceSummary, workspaceId: string): StoredWorkspace {
    const workspace = this.deps.workspaces().find((candidate) => candidate.id === workspaceId);
    if (!workspace || (workspace.spaceId ?? 'space_local') !== space.id) {
      throw new HandoffError('This project does not belong to the source Space.');
    }
    return workspace;
  }

  /** Call a Runtime; an older Runtime without hand-off answers 404. */
  private async onRuntime<T>(endpoint: ResolvedEndpoint, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (isMissingRoute(error)) {
        throw new HandoffError(`${endpoint.space.name} runs a Zod version without hand-off. Update Zod there and reconnect.`);
      }
      throw error;
    }
  }

  /** The project's identity on the source and where the target would keep it. */
  private async plan(source: ResolvedEndpoint, target: ResolvedEndpoint, workspaceId: string): Promise<{
    project: HandoffProjectInfo;
    plan: HandoffPlan;
  }> {
    const project = await this.onRuntime(source, () => this.runtime.describeHandoffProject(source.runtimeUrl, workspaceId));
    const plan = await this.onRuntime(target, () => this.runtime.planHandoffDestination(target.runtimeUrl, project));
    return { project, plan };
  }

  async preflight(request: HandoffPreflightRequest): Promise<HandoffPreflight> {
    if (request.source.spaceId === request.target.spaceId) {
      throw new HandoffError('Choose a different Space to hand off to.');
    }
    const source = this.resolve(request.accountId, request.source, 'source');
    const target = this.resolve(request.accountId, request.target, 'target');
    this.sourceWorkspace(source.space, request.source.workspaceId);
    const { project, plan } = await this.plan(source, target, request.source.workspaceId);
    return {
      projectName: project.name,
      mode: plan.mode,
      returning: plan.origin,
      destinationPath: plan.path,
      targetHost: plan.hostname,
    };
  }

  cancel(handoffId: string): boolean {
    const entry = this.active.get(handoffId);
    if (!entry?.cancellable) return false;
    entry.controller.abort(new HandoffError('Hand-off cancelled.'));
    return true;
  }

  async start(request: HandoffStartRequest): Promise<HandoffResult> {
    if (request.source.spaceId === request.target.spaceId) {
      throw new HandoffError('Choose a different Space to hand off to.');
    }
    if (this.active.has(request.handoffId)
      || [...this.active.values()].some((entry) => entry.chatId === request.source.chatId)) {
      throw new HandoffError('This Chat is already being handed off.');
    }
    const controller = new AbortController();
    const entry = { controller, chatId: request.source.chatId, cancellable: true, landed: false };
    this.active.set(request.handoffId, entry);
    let phase: HandoffPhase = 'preparing';
    let lastProgressAt = 0;
    const emit = (next: HandoffPhase, bytes: { transferred?: number; total?: number | null } = {}, force = true) => {
      phase = next;
      const now = Date.now();
      if (!force && now - lastProgressAt < (this.deps.progressIntervalMs ?? 150)) return;
      lastProgressAt = now;
      this.emit('progress', { handoffId: request.handoffId, phase: next, cancellable: entry.cancellable, ...bytes });
    };
    try {
      return await this.run(request, controller.signal, entry, emit);
    } catch (error) {
      if (controller.signal.aborted) {
        throw new HandoffError(entry.landed
          ? 'Hand-off stopped after the project reached the other Space. The Chat stays here; hand it off again to finish.'
          : 'Hand-off cancelled. The Chat stays in this Space.', phase);
      }
      if (error instanceof HandoffError) throw error;
      throw new HandoffError(`${PHASE_FAILURE[phase]}: ${describe(error)}`, phase);
    } finally {
      this.active.delete(request.handoffId);
    }
  }

  private async run(
    request: HandoffStartRequest,
    signal: AbortSignal,
    entry: { cancellable: boolean; landed: boolean },
    emit: (phase: HandoffPhase, bytes?: { transferred?: number; total?: number | null }, force?: boolean) => void,
  ): Promise<HandoffResult> {
    const accountId = request.owner.accountId;
    if (request.owner.runtimeUrl !== request.source.runtimeUrl || request.owner.generation !== request.source.generation) {
      throw new HandoffError('The source Space changed. Reopen the hand-off and try again.');
    }
    const source = this.resolve(accountId, request.source, 'source');
    const target = this.resolve(accountId, request.target, 'target');
    const workspace = this.sourceWorkspace(source.space, request.source.workspaceId);
    const assertCurrent = () => {
      if (!source.isCurrent()) throw new HandoffError(`${source.space.name} disconnected during the hand-off.`);
      if (!target.isCurrent()) throw new HandoffError(`${target.space.name} disconnected during the hand-off.`);
    };

    emit('preparing');
    const { plan } = await this.plan(source, target, request.source.workspaceId);
    // The Chat goes first: it is small, and a busy Chat should stop the
    // hand-off before minutes of copying.
    const chatResponse = await this.runtime.exportChatHandoff(
      source.runtimeUrl, request.source.workspaceId, request.source.chatId, signal,
    );
    const chatRevision = chatResponse.headers.get(HANDOFF_REVISION_HEADER);
    const chatArchive = new Uint8Array(await chatResponse.arrayBuffer());
    signal.throwIfAborted();
    assertCurrent();

    emit('packing');
    const filesResponse = await this.runtime.exportHandoffFiles(source.runtimeUrl, request.source.workspaceId, {
      mode: plan.mode,
      known_commits: plan.mode === 'update' ? plan.known_commits : [],
    }, signal);
    if (!filesResponse.body) throw new Error('The source Runtime sent an empty project archive.');
    signal.throwIfAborted();
    assertCurrent();
    const total = Number(filesResponse.headers.get('content-length')) || null;
    let transferred = 0;
    emit('transferring', { transferred, total });
    const counted = filesResponse.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        transferred += chunk.byteLength;
        emit('transferring', { transferred, total }, false);
        controller.enqueue(chunk);
      },
      flush() {
        emit('unpacking', { transferred, total });
      },
    }));
    const files = await this.runtime.importHandoffFiles(target.runtimeUrl, { mode: plan.mode }, counted, signal);
    entry.landed = true;

    // The target now holds the project; from here the hand-off completes.
    signal.throwIfAborted();
    entry.cancellable = false;
    emit('registering');
    assertCurrent();
    const workspaceId = await this.attach(target, workspace.label, files.workspace_root);

    emit('moving-chat');
    const imported = await this.runtime.importChatHandoff(
      target.runtimeUrl, workspaceId, chatArchive, { sourceSpace: source.space.name },
    );

    emit('finishing');
    const warnings = [...files.warnings, ...imported.warnings];
    let archivedSource = false;
    try {
      const completed = await this.runtime.completeChatHandoff(
        source.runtimeUrl, request.source.workspaceId, request.source.chatId, {
          target_space: target.space.name,
          target_host: plan.hostname,
          target_workspace_root: files.workspace_root,
          target_chat_id: imported.chat.chat_id,
          archive: request.archiveSource,
          expected_revision: chatRevision,
        },
      );
      archivedSource = completed.archived;
    } catch (error) {
      warnings.push(`The original Chat on ${source.space.name} was not updated: ${describe(error)}`);
    }
    return {
      handoffId: request.handoffId,
      targetSpaceId: target.space.id,
      workspaceId,
      chatId: imported.chat.chat_id,
      workspaceRoot: files.workspace_root,
      mode: files.mode,
      files: files.files,
      archivedSource,
      backups: files.backups,
      warnings,
    };
  }

  /**
   * The target Space's project already at `workspaceRoot`, if any. The Runtime
   * reports resolved paths, while a project opened through a symlink was
   * registered under its own spelling; attaching again would duplicate it.
   * Only an older Runtime without the lookup is tolerated.
   */
  private async existingProject(target: ResolvedEndpoint, workspaceRoot: string): Promise<string | null> {
    let ids: string[];
    try {
      ids = await this.runtime.findWorkspacesAt(target.runtimeUrl, workspaceRoot);
    } catch (error) {
      if (isMissingRoute(error)) return null;
      throw error;
    }
    return this.deps.workspaces().find((workspace) => ids.includes(workspace.id)
      && (workspace.spaceId ?? 'space_local') === target.space.id)?.id ?? null;
  }

  private async attach(target: ResolvedEndpoint, label: string, workspaceRoot: string): Promise<string> {
    const { space } = target;
    try {
      const existing = await this.existingProject(target, workspaceRoot);
      if (existing) return existing;
      if (space.kind === 'ssh') {
        if (!space.connection) throw new Error('The target Space has no SSH connection.');
        const attached = await this.deps.ssh.addWorkspace({
          label,
          host: space.connection.host,
          user: space.connection.user,
          port: space.connection.port,
          remoteRoot: workspaceRoot,
          identityFile: space.connection.identityFile,
          configAlias: space.connection.configAlias,
        }, { shouldPersist: target.isCurrent });
        return attached.id;
      }
      const attached = await this.deps.orchestrator.attachLocalWorkspace(
        workspaceRoot, target.runtimeUrl, label, target.isCurrent,
      );
      return attached.workspaceId;
    } catch (error) {
      // The project is in place; handing off again updates it and retries this.
      throw new HandoffError(
        `The project reached ${space.name}, but Desktop could not open it there (${describe(error)}). `
        + 'Hand off the Chat again to finish.',
        'registering',
      );
    }
  }
}

const PHASE_FAILURE: Record<HandoffPhase, string> = {
  preparing: 'Could not prepare the hand-off',
  packing: 'Could not pack the project',
  transferring: 'Copying the project failed',
  unpacking: 'Could not unpack the project on the target',
  registering: 'Could not open the project on the target',
  'moving-chat': 'Could not move the Chat',
  finishing: 'Could not finish the hand-off',
};
