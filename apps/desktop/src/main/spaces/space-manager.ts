import { EventEmitter } from 'node:events';
import type Store from 'electron-store';
import {
  LOCAL_SPACE_ID,
  parseSpaceIdentity,
  parseSpacePreferences,
  SPACE_COLORS,
  type SpaceActivationResult,
  type ForceRestartSpaceRequest,
  type SpaceSummary,
  type SpacesSnapshot,
  type SpaceLifecycleRequest,
  type SpaceAppearanceMigration,
} from '../../shared/space-types.js';
import type { DesktopStoreSchema, StoredSpace, StoredSshSpace } from '../config/store.js';
import type { SSHService } from '../ssh/service.js';
import { buildRemoteHostId } from '../ssh/host-connection.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import { ensureSshSpace, reconcileStoredSpaces } from './space-store.js';
import { parseSshPickerConnectRequest } from '../ssh/ipc-validation.js';
import { normalizeSshConnectionIdentity } from '../ssh/validation.js';

/** The per-mode colors, sent only once set, so an unset one follows its default. */
function summaryModeColors(space: StoredSpace): Pick<SpaceSummary, 'darkSurface' | 'lightSurface' | 'themeId'> {
  return {
    ...(space.darkSurface !== undefined ? { darkSurface: space.darkSurface } : {}),
    ...(space.lightSurface !== undefined ? { lightSurface: space.lightSurface } : {}),
    ...(space.themeId !== undefined ? { themeId: space.themeId } : {}),
  };
}

export class SpaceManager extends EventEmitter {
  private storePublishQueued = false;
  private activationSequence = 0;
  private readonly connectionEpochs = new Map<string, number>();
  private readonly connections = new Map<string, {
    promise: Promise<SpaceActivationResult['endpoint']>;
    isCurrent: () => boolean;
  }>();

  constructor(
    private readonly store: Store<DesktopStoreSchema>,
    private readonly sshService: SSHService,
    private readonly orchestrator: Orchestrator,
  ) {
    super();
    reconcileStoredSpaces(this.store);
    orchestrator.onLocalRuntimeChanged(() => this.publishChanged());
    const observedStore = this.store as Store<DesktopStoreSchema> & {
      onDidAnyChange?: (listener: () => void) => () => void;
    };
    if (typeof observedStore.onDidAnyChange === 'function') {
      observedStore.onDidAnyChange(() => this.scheduleStorePublish());
    }
  }

  override on(event: 'changed', listener: (snapshot: SpacesSnapshot) => void): this;
  override on(event: string, listener: (...args: never[]) => void): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  publishChanged(): void {
    this.emit('changed', this.getSnapshot());
  }

  private scheduleStorePublish(): void {
    if (this.storePublishQueued) return;
    this.storePublishQueued = true;
    queueMicrotask(() => {
      this.storePublishQueued = false;
      this.publishChanged();
    });
  }

  getSnapshot(appearance?: SpaceAppearanceMigration): SpacesSnapshot {
    const spaces = reconcileStoredSpaces(this.store, {
      localAccent: appearance?.accountId === this.store.get('authenticatedUserId') ? appearance?.localAccent : undefined,
      localSurface: appearance?.accountId === this.store.get('authenticatedUserId') ? appearance?.localSurface : undefined,
    });
    const activeSpaceId = this.store.get('lastActiveSpaceId') || LOCAL_SPACE_ID;
    const workspaces = this.store.get('workspaces');
    const remoteHosts = new Map(
      this.sshService.listHosts().map((host) => [host.id, host] as const),
    );
    const localRuntime = this.orchestrator.getLocalRuntimeConnection();

    const summaries: SpaceSummary[] = spaces.map((space) => {
      const workspaceIds = workspaces
        .filter((workspace) => workspace.spaceId === space.id)
        .map((workspace) => workspace.id);
      if (space.kind === 'local') {
        return {
          id: space.id,
          name: space.name,
          icon: space.icon ?? 'monitor',
          color: space.color ?? SPACE_COLORS[0],
          surface: space.surface,
          ...summaryModeColors(space),
          kind: space.kind,
          isActive: space.id === activeSpaceId,
          ...localRuntime,
          runtimeTransportToken: null,
          hostId: null,
          workspaceIds,
          lastActiveWorkspaceId: space.lastActiveWorkspaceId,
          failure: null,
          connection: null,
        };
      }

      const hostId = buildRemoteHostId(space);
      const host = remoteHosts.get(hostId);
      return this.sshSummary(space, activeSpaceId, workspaceIds, hostId, host);
    });

    return { activeSpaceId, spaces: summaries };
  }

  private sshSummary(
    space: StoredSshSpace,
    activeSpaceId: string,
    workspaceIds: string[],
    hostId: string,
    host: ReturnType<SSHService['listHosts']>[number] | undefined,
  ): SpaceSummary {
    return {
      id: space.id,
      name: space.name,
      icon: space.icon ?? 'server',
      color: space.color ?? SPACE_COLORS[1],
      surface: space.surface ?? null,
      ...summaryModeColors(space),
      kind: space.kind,
      isActive: space.id === activeSpaceId,
      status: host?.status ?? 'idle',
      connected: host?.connected ?? false,
      runtimeUrl: host?.runtimeUrl ?? null,
      runtimeTransportToken: null,
      generation: host?.generation ?? 0,
      hostId,
      workspaceIds,
      lastActiveWorkspaceId: space.lastActiveWorkspaceId,
      error: host?.error ?? null,
      failure: host?.failure ?? null,
      connection: {
        host: space.host,
        user: space.user,
        port: space.port,
        identityFile: space.identityFile,
        configAlias: space.configAlias,
      },
    };
  }

  updatePreferences(spaceId: string, input: unknown): SpacesSnapshot {
    const preferences = parseSpacePreferences(input);
    const spaces = reconcileStoredSpaces(this.store);
    if (!spaces.some((space) => space.id === spaceId)) throw new Error(`Space ${spaceId} was not found.`);
    this.store.set('spaces', spaces.map((space) => space.id === spaceId
      ? { ...space, ...preferences, ...(space.kind === 'local' && preferences.color ? { accentMigrationPending: false } : {}), updatedAt: new Date().toISOString() }
      : space));
    const snapshot = this.getSnapshot();
    this.emit('changed', snapshot);
    return snapshot;
  }

  /** Persist machine identity only. Activation and project registration are separate actions. */
  createSshSpace(input: unknown): SpaceSummary {
    const request = parseSshPickerConnectRequest(input);
    const preferences = parseSpaceIdentity((input as { preferences?: unknown }).preferences);
    const { host, user, sshPort, identityFile, configAlias } = normalizeSshConnectionIdentity({
      ...request, sshPort: request.port,
    });
    const space = ensureSshSpace(this.store, { host, user, port: sshPort, identityFile, configAlias }, { preferences });
    const snapshot = this.getSnapshot();
    this.emit('changed', snapshot);
    return snapshot.spaces.find((candidate) => candidate.id === space.id)!;
  }

  /** Connect the machine without changing Space selection or focused project. */
  async connect(spaceId: string): Promise<SpaceActivationResult['endpoint']> {
    const space = reconcileStoredSpaces(this.store).find((candidate) => candidate.id === spaceId);
    if (!space) throw new Error(`Space ${spaceId} was not found.`);
    if (space.kind !== 'ssh') return null;
    const pending = this.connections.get(spaceId);
    if (pending?.isCurrent()) return pending.promise;
    const accountId = this.store.get('authenticatedUserId');
    if (!accountId) throw new Error('The Cairnly runtime must be ready before connecting a Space.');
    const accountIsCurrent = this.orchestrator.captureWorkspaceAttachmentScope('ssh', accountId);
    const epoch = (this.connectionEpochs.get(spaceId) ?? 0) + 1;
    this.connectionEpochs.set(spaceId, epoch);
    const isCurrent = () => accountIsCurrent() && this.connectionEpochs.get(spaceId) === epoch
      && (this.store.get('spaces') ?? []).some(candidate => candidate.id === spaceId);
    const connection = this.connectRuntime(space, isCurrent).finally(() => {
      // Retired cleanup cannot remove a newer account's pending connection.
      if (this.connections.get(spaceId)?.promise === connection) this.connections.delete(spaceId);
      if (isCurrent()) this.publishChanged();
    });
    this.connections.set(spaceId, { promise: connection, isCurrent });
    return connection;
  }

  private lifecycleTarget(request: SpaceLifecycleRequest): SpaceSummary & { hostId: string } {
    const space = this.getSnapshot().spaces.find(candidate => candidate.id === request.spaceId);
    if (!space || space.kind !== 'ssh' || !space.hostId) throw new Error('Only an existing SSH Space can be disconnected or removed.');
    if (this.store.get('authenticatedUserId') !== request.accountId || space.generation !== request.generation) {
      throw new Error('The account or Space connection changed; confirm again.');
    }
    return { ...space, hostId: space.hostId };
  }

  async disconnect(request: SpaceLifecycleRequest): Promise<SpacesSnapshot> {
    const space = this.lifecycleTarget(request);
    const accountIsCurrent = this.orchestrator.captureWorkspaceAttachmentScope('ssh', request.accountId);
    const epoch = (this.connectionEpochs.get(space.id) ?? 0) + 1;
    this.connectionEpochs.set(space.id, epoch);
    if (this.store.get('lastActiveSpaceId') === space.id) this.activationSequence++;
    await this.sshService.disconnectHost(space.hostId);
    if (!accountIsCurrent() || this.connectionEpochs.get(space.id) !== epoch) throw new Error('Space disconnection was superseded.');
    this.publishChanged();
    return this.getSnapshot();
  }

  async remove(request: SpaceLifecycleRequest): Promise<SpacesSnapshot> {
    const space = this.lifecycleTarget(request);
    const accountIsCurrent = this.orchestrator.captureWorkspaceAttachmentScope('ssh', request.accountId);
    const epoch = (this.connectionEpochs.get(space.id) ?? 0) + 1;
    this.connectionEpochs.set(space.id, epoch);
    const isCurrent = () => accountIsCurrent()
      && this.connectionEpochs.get(space.id) === epoch;
    if (this.store.get('lastActiveSpaceId') === space.id) {
      this.activationSequence++;
      this.store.set('lastActiveSpaceId', LOCAL_SPACE_ID);
      this.publishChanged();
      await this.orchestrator.activateWorkspace(null);
    }
    if (!isCurrent()) throw new Error('Space removal was superseded.');
    await this.sshService.disconnectHost(space.hostId);
    if (!isCurrent()) throw new Error('Space removal was superseded.');
    // Remove only Desktop registrations. This never stops the remote daemon,
    // deletes a folder/database, or issues a Runtime data-deletion request.
    // A registration may have finished while disconnecting. Read the live
    // registrations so reconciliation cannot recreate the removed machine.
    for (;;) {
      if (!isCurrent()) throw new Error('Space removal was superseded.');
      const workspaceId = this.store.get('workspaces').find(workspace => workspace.spaceId === space.id)?.id;
      if (!workspaceId) break;
      await this.sshService.removeWorkspace(workspaceId);
      if (this.store.get('workspaces').some(workspace => workspace.id === workspaceId)) {
        throw new Error('The project registration could not be removed; try again.');
      }
    }
    if (!isCurrent()) throw new Error('Space removal was superseded.');
    this.store.set('spaces', this.store.get('spaces').filter(candidate => candidate.id !== space.id));
    this.publishChanged();
    return this.getSnapshot();
  }

  private async connectRuntime(space: StoredSshSpace, accountIsCurrent: () => boolean): Promise<SpaceActivationResult['endpoint']> {
    if (!accountIsCurrent()) throw new Error('Space connection was superseded.');
    const connected = await this.sshService.connectHostDescriptor(space);
    const isCurrent = () => accountIsCurrent() && this.sshService.listHosts().some(host =>
      host.id === connected.hostId && host.connected && host.generation === connected.generation
      && host.runtimeUrl === connected.runtimeUrl);
    if (!isCurrent()) throw new Error('Space connection was superseded.');
    // Transport authentication belongs to SSH bootstrap. GitLab/Harness PATs
    // belong to this Runtime's encrypted store; connecting must not copy This
    // Mac's credentials or undo an explicit Disconnect in the selected Space.
    return {
      hostId: connected.hostId,
      runtimeUrl: connected.runtimeUrl,
      runtimeTransportToken: connected.runtimeTransportToken,
      generation: connected.generation,
      workspaceIds: connected.workspaceIds,
    };
  }

  async forceRestart(request: ForceRestartSpaceRequest): Promise<SpaceActivationResult['endpoint']> {
    const space = this.getSnapshot().spaces.find(candidate => candidate.id === request.spaceId);
    if (!space || space.kind !== 'ssh' || !space.hostId) throw new Error('Force stop is only available for an existing SSH Space.');
    if (this.store.get('lastActiveSpaceId') !== request.spaceId) throw new Error('Space selection changed; force stop confirmation was cancelled.');
    await this.sshService.forceStopHostRuntime(space.hostId, request);
    if (this.store.get('authenticatedUserId') !== request.accountId) throw new Error('Force stop account changed; reconnection was cancelled.');
    if (this.store.get('lastActiveSpaceId') !== request.spaceId) throw new Error('Space selection changed; reconnection was cancelled.');
    return this.connect(space.id);
  }

  async activate(spaceId: string, assertCanConnect?: () => void): Promise<SpaceActivationResult> {
    const space = reconcileStoredSpaces(this.store).find((candidate) => candidate.id === spaceId);
    if (!space) throw new Error(`Space ${spaceId} was not found.`);
    const accountId = this.store.get('authenticatedUserId');
    const accountIsCurrent = space.kind === 'ssh' && accountId
      ? this.orchestrator.captureWorkspaceAttachmentScope('ssh', accountId)
      : () => this.store.get('authenticatedUserId') === accountId;
    const sequence = ++this.activationSequence;
    const isCurrent = () => accountIsCurrent() && sequence === this.activationSequence && this.store.get('lastActiveSpaceId') === space.id;

    // Selection is durable before any network work. A failed SSH Space stays
    // selected and presents its retry state instead of silently falling local.
    this.store.set('lastActiveSpaceId', space.id);
    this.publishChanged();
    // Invalidate any older workspace activation, including one already awaiting SSH.
    // This only clears focus; existing chat streams and endpoint pools stay alive.
    await this.orchestrator.activateWorkspace(null);
    if (!isCurrent()) return { activated: false, snapshot: this.getSnapshot(), endpoint: null };

    if (space.kind === 'ssh') assertCanConnect?.();
    const endpoint = await this.connect(space.id);

    // A Space is a machine. The renderer restores its working page immediately
    // and focus-driven activation chooses a project only if that page needs one.
    // A late connection must not restore an old project over Settings/Marketplace.
    const snapshot = this.getSnapshot();
    this.emit('changed', snapshot);
    return { activated: isCurrent(), snapshot, endpoint };
  }
}
