import type { RuntimeGitClient } from 'cairnly-runtime-bindings/git';
import { LegacyGitMetadataMigration } from '../services/git/legacy-metadata.js';
/**
 * Workspace lifecycle — runtime bootstrap plus desktop-owned workspace records.
 *
 * Local workspace ids are runtime-assigned (`ws_<12 hex>`). SSH workspaces
 * may also have a temporary desktop id until their first connection registers
 * them with the remote runtime.
 */

import { app } from 'electron';
import { runtimeHomePaths, runtimeLaunchEnv } from '../runtime/runtime-paths.js';
import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import Store from 'electron-store';
import { Mutex } from 'async-mutex';

import {
  registerWorkspace,
  resolveRemoteWorkspaceBinding,
  resolveWorkspaceBinding,
  type ComposerPreferences,
  type WorkspaceBinding,
  createAttachedRuntimeCliAdapter,
  createLocalRuntimeCliAdapter,
  type RuntimeCliAdapter,
  configureRuntimeClientIdentity,
  RuntimeManager,
  variant,
  packagedRuntimeInstallDir,
  packagedRuntimeInstallDirEnvKey,
  packagedRuntimeEnvironmentExecutablePath,
  runtimeInstanceEnv,
  runtimeInstanceLogPath,
  runtimeBootstrapOptions,
  runtimeExecutablePath,
  ensureRuntime as ensureRuntimeBinding,
  runtimeSetupEventFromBootstrap,
  type RuntimeBootstrapOptions,
  type RuntimeEnsureEvent,
} from 'cairnly-runtime-bindings/node';
import { deleteWorkspace, getWorkspace, isRuntimeError, listWorkspaces, runtimeJson } from 'cairnly-runtime-bindings/api';
import { RuntimeLogBuffer, type RuntimeLogEntry } from '../lib/log-buffer.js';
import { purgeRemovedLocalWorkspace, restoreRemovedLocalWorkspace } from './removed-workspaces.js';
import {
  followMovedLocalWorkspace,
  mergeWorkspaceRecords,
  reconcileWorkspaceIds,
  rememberedWorkspaceMoves,
  rememberWorkspaceMove,
  renameWorkspaceReferences,
  replaceLocalWorkspaceRecordId,
  sameLocalWorkspaceRoot,
  type WorkspaceIdMove,
} from './moved-workspaces.js';
import { RuntimeLogTail } from '../lib/log-tail.js';
import type { ManagerWorkspaceMetadata } from './manager-navigation.js';
import { normalizeWorkspaceAppearance } from '../../shared/workspace-appearance.js';
import { desktopClientVersion, requiredRuntimeVersion } from '../config/version.js';

import {
  buildLocalWorkspaceKey,
  archiveUnlistedLocalWorkspaceRecord,
  buildRemoteWorkspaceKey,
  defaultWorkspaceLabel,
  deleteLocalWorkspaceRecord,
  flushLegacyWorkspaceRecords,
  forgetRemovedLocalWorkspaceRecords,
  markProjectlessWorkspaceRecord,
  PROJECTLESS_WORKSPACE_FOLDER,
  isLocalWorkspace,
  isRuntimeWorkspaceId,
  normalizeLocalWorkspaceRoot,
  normalizeRemoteWorkspaceRoot,
  listRemovedLocalWorkspaceRecords,
  renameLocalWorkspaceRecord,
  updateLocalWorkspaceRecord,
  type DesktopStoreSchema,
  type StoreLike,
  type StoredLocalWorkspace,
  type StoredRemoteWorkspace,
  type StoredWorkspace,
} from '../config/store.js';
import type {
  DesktopRemovedWorkspaceSummary,
  DesktopWorkspaceSummary,
  ExplorationWorkspaceCategory,
} from '../../shared/workspace-types.js';
import type { WorkspaceEditPatch } from '../../shared/workspace-appearance.js';
import log from 'electron-log/main.js';
import type { ChatNavigationReference } from '../../shared/chat-route.js';
import { LOCAL_SPACE_ID } from '../../shared/space-types.js';

configureRuntimeClientIdentity({ name: 'desktop', version: desktopClientVersion(), variant: variant.variant });

function desktopRuntimeInstanceOptions(clientUid?: string) {
  return {
    clientName: 'desktop' as const,
    clientVersion: desktopClientVersion(),
    requiredRuntimeVersion: requiredRuntimeVersion(),
    variant,
    clientUid,
  };
}

function resolveBootstrapOptions(
  clientUid?: string,
): RuntimeBootstrapOptions {
  // Packaged: runtime-bindings owns runtime resolution/startup.
  if (app.isPackaged) {
    const bootstrapOptions = runtimeBootstrapOptions({
      clientName: 'desktop',
      clientVersion: desktopClientVersion(),
      requiredRuntimeVersion: requiredRuntimeVersion(),
      variant,
      clientUid,
      channel: variant.electronUpdateChannel,
      packagedRuntimeRequired: true,
    });
    return {
      ...bootstrapOptions,
    };
  }

  // Dev: an explicit runtime binary (CAIRNLY_RUNTIME_BINARY) wins, so you can
  // dev-test the packaged PyApp launcher without installing it system-wide.
  // Pin its first-run install to the per-channel dir, mirroring packaged mode.
  const explicitBinary = process.env.CAIRNLY_RUNTIME_BINARY?.trim();
  if (explicitBinary) {
    return {
      runtimeBinary: explicitBinary,
      runtimeBinaryEnv: {
        ...runtimeInstanceEnv(desktopRuntimeInstanceOptions(clientUid)),
        [packagedRuntimeInstallDirEnvKey()]: packagedRuntimeInstallDir(desktopRuntimeInstanceOptions(clientUid)),
      },
      expectedRuntimeVersion: requiredRuntimeVersion(),
      expectedRuntimeVariant: variant.variant,
    };
  }

  // Intentional sync boundary: this constructor must choose one launch adapter
  // before RuntimeManager is created. These are two local existence checks only.
  // Dev: prefer an installed runtime executable if present; otherwise fall back
  // to `uv run python -m local_runtime` against the repo source. We spawn the
  // real uv `.exe` (not the `.cmd` alias) so Windows needs no shell + no console.
  const stagedBinary = runtimeExecutablePath({ variant });
  if (existsSync(stagedBinary)) {
    return {
      runtimeBinary: stagedBinary,
      runtimeBinaryEnv: runtimeInstanceEnv(desktopRuntimeInstanceOptions(clientUid)),
      expectedRuntimeVersion: requiredRuntimeVersion(),
      expectedRuntimeVariant: variant.variant,
    };
  }
  const repoRuntimeDir = join(app.getAppPath(), '..', 'runtime');
  const moduleEntry = join(repoRuntimeDir, 'local_runtime', '__main__.py');
  if (existsSync(moduleEntry)) {
    return {
      devSourceRun: true,
      repoRuntimeDir,
      runtimeBinaryEnv: runtimeInstanceEnv(desktopRuntimeInstanceOptions(clientUid)),
    };
  }
  return {};
}

function workspaceSummary(workspace: StoredLocalWorkspace): DesktopWorkspaceSummary {
  return {
    id: workspace.id,
    workspace_root: workspace.workspaceRoot,
    workspace_key: workspace.workspaceKey,
    label: workspace.label,
    chat_count: 0,
    pinned_count: 0,
    last_chat_id: null,
    last_chat_title: null,
    last_updated_at: null,
    created_at: workspace.createdAt,
    updated_at: workspace.updatedAt,
    last_seen_at: workspace.updatedAt,
    last_client: 'desktop',
    exploration_category: workspace.explorationCategory ?? null,
    is_projectless: workspace.isProjectless === true,
    appearance: workspace.appearance ?? null,
  };
}

export type InitResult = Awaited<ReturnType<RuntimeManager['initializeReadyRuntime']>>;

export type ManagedWorkspaceBinding = {
  /** Runtime-assigned workspace id (`ws_<12 hex>`). */
  workspaceId: string;
  binding: WorkspaceBinding;
  chatStorageKey: string;
  workspacePath: string;
  label: string;
  kind: 'local' | 'ssh';
  /** Same as workspaceId — retained for compatibility with remote reconnect flows. */
  remoteWorkspaceId?: string;
};

/**
 * The shell to advertise in the runtime Environment block for a LOCAL workspace.
 * The agent's execute backend runs commands as `cmd /c` on Windows and `sh -c`
 * on POSIX. Windows has no `$SHELL`, so without this the Environment "Shell:"
 * line would be omitted and the model — biased toward POSIX — might emit
 * `ls`/`grep` that don't resolve under `cmd /c`. Telling it `cmd.exe` steers it
 * to native commands + the managed `git`/`uv`/`npm`/`python`. (SSH workspaces
 * keep the remote shell and are intentionally not routed through this.)
 */
function localAgentShell(): string | null {
  return process.env.SHELL ?? (process.platform === 'win32' ? 'cmd.exe' : null);
}

function buildLocalBinding(workspace: StoredLocalWorkspace): WorkspaceBinding {
  return resolveWorkspaceBinding({
    cwd: workspace.workspaceRoot,
    workspaceRoot: workspace.workspaceRoot,
    workspaceKey: workspace.workspaceKey,
    workspaceSource: 'local',
    hostClient: 'desktop',
    clientName: 'Cairnly Desktop',
    platform: process.platform,
    shell: localAgentShell(),
    skillsPaths: [],
  });
}

type RemoteWorkspaceEnvironment = {
  platform: 'linux' | 'darwin' | null;
  shell: string | null;
};

function buildRemoteBinding(
  workspace: StoredRemoteWorkspace,
  environment: RemoteWorkspaceEnvironment = { platform: null, shell: null },
): WorkspaceBinding {
  return resolveRemoteWorkspaceBinding({
    cwd: workspace.remoteRoot,
    workspaceRoot: workspace.remoteRoot,
    workspaceKey: workspace.workspaceKey,
    remoteHost: workspace.host,
    remoteUser: workspace.user,
    remotePort: workspace.port,
    remotePath: workspace.remoteRoot,
    hostClient: 'desktop',
    clientName: 'Cairnly Desktop',
    platform: environment.platform,
    shell: environment.shell,
  });
}

function toManagedLocal(workspace: StoredLocalWorkspace): ManagedWorkspaceBinding {
  return {
    workspaceId: workspace.id,
    binding: buildLocalBinding(workspace),
    chatStorageKey: workspace.workspaceKey,
    workspacePath: workspace.workspaceRoot,
    label: workspace.label,
    kind: 'local',
  };
}

function toManagedRemote(
  workspace: StoredRemoteWorkspace,
  environment?: RemoteWorkspaceEnvironment,
): ManagedWorkspaceBinding {
  return {
    workspaceId: workspace.id,
    binding: buildRemoteBinding(workspace, environment),
    chatStorageKey: workspace.workspaceKey,
    workspacePath: workspace.remoteRoot,
    label: workspace.label,
    kind: 'ssh',
    remoteWorkspaceId: workspace.id,
  };
}

export class WorkspaceManager {
  readonly runtime: RuntimeManager;
  private readonly legacyGitMetadata: LegacyGitMetadataMigration;
  private readonly runtimeCli: RuntimeCliAdapter;
  private readonly store: Store<DesktopStoreSchema>;
  private readonly bootstrapOptions: RuntimeBootstrapOptions;
  private readonly runtimeSetupListeners = new Set<(event: RuntimeEnsureEvent) => void>();
  private readonly logBuffer: RuntimeLogBuffer;
  private readonly logTail: RuntimeLogTail;
  private readonly workspacePersistence = new Mutex();
  private logTailUnsubscribe: (() => void) | null = null;
  private logTailInitPromise: Promise<void> | null = null;

  private workspaceMoveListenerSet: Set<(moves: WorkspaceIdMove[]) => void> | undefined;

  /** Created on first use, so a manager built without its constructor (tests) still works. */
  private get workspaceMoveListeners(): Set<(moves: WorkspaceIdMove[]) => void> {
    return this.workspaceMoveListenerSet ??= new Set();
  }

  constructor(store: Store<DesktopStoreSchema>) {
    this.store = store;
    this.legacyGitMetadata = new LegacyGitMetadataMigration(store);

    // Evict records whose ids don't match a currently supported persisted
    // shape. Local workspaces still require runtime-assigned `ws_<hex>` ids;
    // SSH workspaces can be locally saved as `ssh_<hex>` before opening.
    flushLegacyWorkspaceRecords({
      get: (key) => this.store.get(key),
      set: (key, value) => this.store.set(key, value as never),
    });
    markProjectlessWorkspaceRecord({
      get: (key) => this.store.get(key),
      set: (key, value) => this.store.set(key, value as never),
    }, join(runtimeHomePaths().cairnlyHome, PROJECTLESS_WORKSPACE_FOLDER));

    this.logBuffer = new RuntimeLogBuffer();
    this.logTail = new RuntimeLogTail();
    const clientUid = this.store.get('clientProfileId');
    this.bootstrapOptions = resolveBootstrapOptions(
      typeof clientUid === 'string' ? clientUid : undefined,
    );
    this.bootstrapOptions.runtimeBinaryEnv = {
      // The adapter inherits ambient env and refreshes Desktop MCP metadata.
      // Only pin Runtime paths/PATH here, so inherited MCP credentials can refresh.
      ...runtimeLaunchEnv({ PATH: process.env.PATH }),
      ...this.bootstrapOptions.runtimeBinaryEnv,
    };
    const onBootstrapEvent = this.bootstrapOptions.onBootstrapEvent;
    this.bootstrapOptions.onBootstrapEvent = (event) => {
      onBootstrapEvent?.(event);
      const progress = runtimeSetupEventFromBootstrap(event);
      for (const listener of this.runtimeSetupListeners) listener(progress);
    };

    // Dev attach mode: when CAIRNLY_RUNTIME_URL is set, skip spawn entirely and
    // point at an externally-managed runtime (e.g. `uv run python -m
    // local_runtime --reload` in another terminal).
    const attachedUrl = process.env.CAIRNLY_RUNTIME_URL?.trim();
    const runtimeCli = attachedUrl
      ? createAttachedRuntimeCliAdapter(attachedUrl)
      : createLocalRuntimeCliAdapter(this.bootstrapOptions);
    this.runtimeCli = runtimeCli;

    if (attachedUrl) {
      log.info(`[runtime] ATTACHED mode — using external runtime at ${attachedUrl}`);
    } else {
      const info = runtimeCli.commandInfo();
      log.info(`[runtime] MANAGED mode — ${info.mode} (${info.command})`);
    }

    this.runtime = new RuntimeManager(
      runtimeCli,
      (level, msg) => log[level](`[runtime] ${msg}`),
    );
    void this.ensureLogTailStarted();
  }

  getRuntimeLog(): RuntimeLogEntry[] {
    return this.logBuffer.snapshot();
  }

  /**
   * Start tailing runtime.log from the desktop runtime instance dir. Non-blocking:
   * uses fs.watchFile only, never spawns a subprocess.
   */
  private ensureLogTailStarted(): Promise<void> {
    if (this.logTailUnsubscribe) return Promise.resolve();
    if (this.logTailInitPromise) return this.logTailInitPromise;
    this.logTailInitPromise = (async () => {
      try {
        const logPath = runtimeInstanceLogPath(desktopRuntimeInstanceOptions(this.runtimeClientUid()));
        await this.logTail.start(logPath);
        this.logTailUnsubscribe = this.logTail.onLine((line) => {
          this.logBuffer.append({ ts: Date.now(), stream: 'file', text: line });
        });
      } catch {
        // Tail setup is best-effort — UI still works without it.
      } finally {
        this.logTailInitPromise = null;
      }
    })();
    return this.logTailInitPromise;
  }

  getAuthenticatedUserId(): string | null {
    return this.store.get('authenticatedUserId');
  }

  private runtimeClientUid(): string | undefined {
    const value = this.store.get('clientProfileId');
    return typeof value === 'string' && value.trim() ? value : undefined;
  }

  setAuthenticatedUserId(userId: string | null): void {
    if (userId && userId.trim()) {
      this.store.set('authenticatedUserId', userId.trim());
      return;
    }

    this.store.set('authenticatedUserId', null);
  }

  getClientProfileId(): string {
    return this.store.get('clientProfileId');
  }

  async ensureRuntime(
    preferences: ComposerPreferences,
    onSetupEvent?: (event: RuntimeEnsureEvent) => void,
    options: { force?: boolean } = {},
  ): Promise<InitResult> {
    const attachedRuntimeUrl = process.env.CAIRNLY_RUNTIME_URL?.trim();
    if (onSetupEvent) this.runtimeSetupListeners.add(onSetupEvent);
    try {
      const setup = await ensureRuntimeBinding({
        clientName: 'desktop',
        clientVersion: desktopClientVersion(),
        clientUid: this.runtimeClientUid(),
        requiredRuntimeVersion: requiredRuntimeVersion(),
        variant,
        channel: variant.electronUpdateChannel,
        packagedRuntimeRequired: app.isPackaged,
        runtimeBootstrapOptions: attachedRuntimeUrl ? undefined : this.bootstrapOptions,
        runtimeCliAdapter: this.runtimeCli,
        onEvent: onSetupEvent,
        force: options.force,
        lazyDependencies: true,
      });
      return await this.runtime.initializeReadyRuntime(setup.runtimeUrl, setup.authToken, preferences);
    } finally {
      if (onSetupEvent) this.runtimeSetupListeners.delete(onSetupEvent);
    }
  }

  getRuntimeCli(): RuntimeCliAdapter {
    return this.runtimeCli;
  }

  /**
   * Materialize the packaged PyApp image without starting the daemon.
   * The orchestrator owns cross-caller coalescing so startup, onboarding, and
   * repair all observe one warm-up result instead of racing the same install
   * directory. Non-packaged/dev adapters implement this as a no-op.
   */
  async warmRuntimeAssets(): Promise<void> {
    await this.runtimeCli.warmRuntime?.();
  }

  async resolveManagedRuntimeCommand(commandName: string): Promise<{ managed: boolean; path: string | null }> {
    const command = this.runtimeCli.commandInfo();
    const managed = command.mode === 'packaged' && !command.command.startsWith('attached:');
    if (!managed) return { managed: false, path: null };

    const path = packagedRuntimeEnvironmentExecutablePath(
      desktopRuntimeInstanceOptions(this.runtimeClientUid()),
      commandName,
    );
    try {
      await access(path);
      return { managed: true, path };
    } catch {
      return { managed: true, path: null };
    }
  }

  async restart(): Promise<string> {
    return await this.runtime.restart();
  }

  async ensureReady(): Promise<string> {
    return await this.runtime.ensureReady();
  }

  private readWorkspaces(): StoredWorkspace[] {
    return this.store.get('workspaces');
  }

  private writeWorkspaces(workspaces: StoredWorkspace[]): void {
    this.store.set('workspaces', workspaces);
  }

  private findLocal(predicate: (workspace: StoredLocalWorkspace) => boolean): StoredLocalWorkspace | null {
    for (const workspace of this.readWorkspaces()) {
      if (workspace.kind === 'local' && predicate(workspace)) {
        return workspace;
      }
    }
    return null;
  }

  listLocalWorkspaces(): DesktopWorkspaceSummary[] {
    return this.readWorkspaces()
      .filter(isLocalWorkspace)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map(workspaceSummary);
  }

  /** Remember an already-owned Runtime registration; this never creates folders or chats. */
  rememberRuntimeWorkspace(reference: ChatNavigationReference, shouldPersist: () => boolean): void {
    if (!shouldPersist()) throw new Error('Chat navigation was superseded.');
    if (!isRuntimeWorkspaceId(reference.workspace_id) || reference.workspace_archived) {
      throw new Error('Chat project is unavailable or archived.');
    }
    const root = normalizeLocalWorkspaceRoot(reference.workspace_root);
    const key = buildLocalWorkspaceKey(root);
    const existing = this.readWorkspaces();
    const prior = this.getLocalWorkspaceById(reference.workspace_id);
    if (prior && normalizeLocalWorkspaceRoot(prior.workspaceRoot) !== root) throw new Error('Workspace identity changed.');
    if (existing.some(row => row.id !== reference.workspace_id && row.kind === 'local' && normalizeLocalWorkspaceRoot(row.workspaceRoot) === root)) {
      throw new Error('This folder has another Desktop project identity.');
    }
    if ((this.records().get('removedWorkspaces') ?? []).some(row => row.id === reference.workspace_id
      || normalizeLocalWorkspaceRoot(row.workspaceRoot) === root)) throw new Error('Restore this project from the recycle bin first.');
    const priorRecord = { ...prior };
    delete priorRecord.registrationArchiveUpdatedAt;
    const record: StoredLocalWorkspace = {
      ...(prior ? priorRecord as StoredLocalWorkspace : {
        id: reference.workspace_id, kind: 'local', spaceId: LOCAL_SPACE_ID,
        workspaceRoot: root, workspaceKey: key,
        label: reference.workspace_name || defaultWorkspaceLabel(root),
        createdAt: reference.created_at, updatedAt: reference.updated_at,
        appearance: normalizeWorkspaceAppearance(reference.appearance) ?? undefined,
        worktree: reference.worktree ?? undefined,
        ...(reference.worktree ? { worktreeMetadataSource: 'runtime' as const } : {}),
      }),
      runtimeWorkspaceKey: reference.workspace_key,
      ...(!prior ? { registrationArchiveUpdatedAt: reference.archive_updated_at } : {}),
    };
    if (!shouldPersist()) throw new Error('Chat navigation was superseded.');
    this.writeWorkspaces([...existing.filter(row => row.id !== record.id), record]);
  }

  renameLocalWorkspace(workspaceId: string, label: string): DesktopWorkspaceSummary {
    return workspaceSummary(renameLocalWorkspaceRecord({
      get: (key) => this.store.get(key),
      set: (key, value) => this.store.set(key, value as never),
    }, workspaceId, label));
  }

  updateLocalWorkspace(workspaceId: string, patch: WorkspaceEditPatch): DesktopWorkspaceSummary {
    return workspaceSummary(updateLocalWorkspaceRecord({
      get: (key) => this.store.get(key),
      set: (key, value) => this.store.set(key, value as never),
    }, workspaceId, patch));
  }

  deleteLocalWorkspace(workspaceId: string, removedAt?: string): StoredLocalWorkspace {
    return deleteLocalWorkspaceRecord(this.records(), workspaceId, removedAt);
  }

  archiveUnlistedLocalWorkspace(input: { id: string; workspaceRoot: string; label: string; archivedAt: string } & ManagerWorkspaceMetadata): void {
    archiveUnlistedLocalWorkspaceRecord(this.records(), input);
  }

  /** The recycle bin's deleted local workspaces, the most recently deleted first. */
  listRemovedLocalWorkspaces(): DesktopRemovedWorkspaceSummary[] {
    return listRemovedLocalWorkspaceRecords(this.records()).map((workspace) => ({
      ...workspaceSummary(workspace),
      removed_at: workspace.removedAt,
      folder_exists: existsSync(workspace.workspaceRoot),
    }));
  }

  /** Puts a deleted workspace back as it was, chats and all (removed-workspaces.ts). */
  restoreRemovedLocalWorkspace(
    workspaceId: string,
    runtimeUrl: string,
    options: { shouldPersist?: () => boolean; navigationUpdatedAt?: string } = {},
  ): Promise<ManagedWorkspaceBinding> {
    return restoreRemovedLocalWorkspace(this.records(), workspaceId, {
      folderExists: existsSync,
      shouldPersist: options.shouldPersist,
      register: async (workspaceRoot, shouldPersist) => {
        if (!shouldPersist()) throw new Error('Workspace restoration was superseded before registration.');
        let archive: { workspace_id: string; archived: boolean; updated_at: string | null };
        try {
          archive = await runtimeJson(runtimeUrl, `/api/workspaces/${encodeURIComponent(workspaceId)}/archive-state`);
        } catch (error) {
          if (options.navigationUpdatedAt !== undefined || !isRuntimeError(error) || error.status !== 404) throw error;
          if (!shouldPersist()) throw new Error('Workspace restoration was superseded before registration.', { cause: error });
          return this.activateLocalWorkspace(workspaceRoot, runtimeUrl, undefined, {
            shouldPersist, restoreArchived: true, allowWorkspaceIdentityChange: true,
          });
        }
        if (!shouldPersist()) throw new Error('Workspace restoration was superseded before registration.');
        if (archive.workspace_id !== workspaceId) throw new Error('Workspace identity changed before restoration.');
        if (archive.updated_at !== null && (typeof archive.updated_at !== 'string' || !Number.isFinite(Date.parse(archive.updated_at)))) {
          throw new Error('Runtime returned an invalid workspace archive revision.');
        }
        // Passive replay may follow a rename after restoration, so its
        // navigation timestamp can be later than the unarchived marker.
        // Never adopt a marker newer than that navigation or clear an archive.
        if (options.navigationUpdatedAt !== undefined && (archive.archived
          || !Number.isFinite(Date.parse(options.navigationUpdatedAt))
          || (archive.updated_at !== null && Date.parse(archive.updated_at) > Date.parse(options.navigationUpdatedAt)))) {
          throw new Error('Workspace archive state changed before navigation restoration.');
        }
        return this.activateLocalWorkspace(workspaceRoot, runtimeUrl, undefined, {
          shouldPersist, restoreArchived: options.navigationUpdatedAt === undefined,
          expectedWorkspaceId: workspaceId, expectedArchiveUpdatedAt: archive.updated_at,
        });
      },
    });
  }

  /** Deletes a deleted workspace for good: the runtime drops its chats and data. */
  purgeRemovedLocalWorkspace(workspaceId: string, runtimeUrl: string): Promise<void> {
    return purgeRemovedLocalWorkspace(this.records(), workspaceId, async (id) => {
      try {
        await deleteWorkspace(runtimeUrl, id);
      } catch (error) {
        // Already gone from the runtime is gone enough.
        if (!isRuntimeError(error) || error.status !== 404) throw error;
      }
    });
  }

  /** Project id changes for a renderer to replay as it starts, oldest first. */
  listWorkspaceMoves(): WorkspaceIdMove[] {
    return rememberedWorkspaceMoves(this.records());
  }

  /** Called with the ids a registration replaced, after the records changed. */
  onWorkspaceMoves(listener: (moves: WorkspaceIdMove[]) => void): () => void {
    this.workspaceMoveListeners.add(listener);
    return () => this.workspaceMoveListeners.delete(listener);
  }

  /**
   * A registration replaced these records' ids with `to`. Re-point the
   * selections that named them and keep the moves for renderers, in the same
   * synchronous step as the record write, so nothing reading the store in
   * between (a Space publication) sees a selection naming a missing project.
   */
  private announceReplacedIds(replaced: readonly string[], to: string): void {
    if (replaced.length === 0) return;
    const records = this.records();
    const moves = replaced.map((from) => ({ from, to }));
    for (const move of moves) {
      renameWorkspaceReferences(records, move.from, move.to);
      rememberWorkspaceMove(records, move);
    }
    this.notifyWorkspaceMoves(moves);
  }

  private notifyWorkspaceMoves(moves: WorkspaceIdMove[]): void {
    for (const listener of this.workspaceMoveListeners) {
      try {
        listener(moves);
      } catch (error) {
        log.warn('[workspaces] a project move listener failed', error);
      }
    }
  }

  /** Swaps a record the runtime folded into another workspace for its new id (moved-workspaces.ts). */
  followMovedLocalWorkspace(workspaceId: string, runtimeUrl: string): Promise<string | null> {
    return followMovedLocalWorkspace(
      this.records(),
      workspaceId,
      (id) => getWorkspace(runtimeUrl, id),
      (oldId, newId) => this.replaceWorkspaceRecordId(oldId, newId),
    );
  }

  /**
   * Rename a project's record (merging when both ids are listed), re-point
   * the selections, keep the move, and tell listeners -- all in one
   * synchronous step, so the renderers hear of the move before the Space
   * publication the record write queues.
   */
  replaceWorkspaceRecordId(oldId: string, newId: string): void {
    if (oldId === newId) return;
    replaceLocalWorkspaceRecordId(this.records(), oldId, newId);
    this.notifyWorkspaceMoves([{ from: oldId, to: newId }]);
  }

  /**
   * Re-registers, by folder, each local project whose id this runtime does not
   * list, so its record takes the id its chats live under (moved-workspaces.ts).
   * A project whose folder is gone is left alone rather than registered anew.
   */
  async reconcileLocalWorkspaceIds(
    runtimeUrl: string,
    onError?: (workspace: StoredLocalWorkspace, error: unknown) => void,
    /** False once the runtime this run talks to was replaced; nothing more is written. */
    isCurrent: () => boolean = () => true,
  ): Promise<WorkspaceIdMove[]> {
    const local = this.readWorkspaces().filter(isLocalWorkspace);
    const present = await Promise.all(local.map((workspace) => access(workspace.workspaceRoot).then(() => true, () => false)));
    const records = local.filter((_, index) => present[index]);
    return reconcileWorkspaceIds(
      records,
      () => listWorkspaces(runtimeUrl),
      async (workspace) => {
        if (!isCurrent()) throw new Error('The runtime changed before the project was re-registered.');
        // No label: registration keeps the stored record's, which is the
        // merged one when the folder is listed under both ids.
        const { workspaceId } = await this.activateLocalWorkspace(workspace.workspaceRoot, runtimeUrl, null, {
          explorationCategory: workspace.explorationCategory,
          isProjectless: workspace.isProjectless,
          // Housekeeping, not use: the project list is ordered by updatedAt.
          preserveUpdatedAt: true,
          // Each project awaits a round trip, so a removal can land in
          // between; writing the record back would bring the project out of
          // the recycle bin. Opening it meanwhile is fine: the record is then
          // listed under the new id, and the move below still applies.
          shouldPersist: () => isCurrent() && this.readWorkspaces().some((listed) =>
            listed.kind === 'local' && sameLocalWorkspaceRoot(listed.workspaceRoot, workspace.workspaceRoot)),
        });
        // The old record is gone when its key matched; when it did not, both
        // ids are listed now and the old one folds into the new.
        if (workspaceId !== workspace.id) this.replaceWorkspaceRecordId(workspace.id, workspaceId);
        return workspaceId;
      },
      onError,
    );
  }

  private records(): StoreLike {
    return {
      get: (key) => this.store.get(key),
      set: (key, value) => this.store.set(key, value as never),
    };
  }

  async migrateLegacyGitMetadata(client: RuntimeGitClient): Promise<void> {
    return this.legacyGitMetadata.migrate(client);
  }

  getLocalWorkspaceById(workspaceId: string): StoredLocalWorkspace | null {
    return this.findLocal((workspace) => workspace.id === workspaceId);
  }

  getLocalWorkspaceByRoot(workspaceRoot: string): StoredLocalWorkspace | null {
    const normalizedRoot = normalizeLocalWorkspaceRoot(workspaceRoot);
    return this.findLocal((workspace) => workspace.workspaceRoot === normalizedRoot);
  }

  getRemoteWorkspaceById(workspaceId: string): StoredRemoteWorkspace | null {
    for (const workspace of this.readWorkspaces()) {
      if (workspace.kind === 'ssh' && workspace.id === workspaceId) {
        return workspace;
      }
    }
    return null;
  }

  getLocalBindingById(workspaceId: string): ManagedWorkspaceBinding | null {
    const workspace = this.getLocalWorkspaceById(workspaceId);
    return workspace ? toManagedLocal(workspace) : null;
  }

  /**
   * Register (or refresh) a local workspace with the runtime and persist
   * the record. Idempotent: the runtime upserts by `(workspace_root,
   * workspace_key)`, so repeated calls for the same path return the same
   * id.
   */
  async activateLocalWorkspace(
    workspacePath: string,
    runtimeUrl: string,
    label?: string | null,
    options: {
      explorationCategory?: ExplorationWorkspaceCategory | null;
      isProjectless?: boolean;
      shouldPersist?: () => boolean;
      expectedWorkspaceId?: string;
      expectedArchiveUpdatedAt?: string | null;
      restoreArchived?: boolean;
      allowWorkspaceIdentityChange?: boolean;
      initialMetadata?: ManagerWorkspaceMetadata;
      /** Keep the stored `updatedAt`: the project list is ordered by it. */
      preserveUpdatedAt?: boolean;
    } = {},
  ): Promise<ManagedWorkspaceBinding> {
    if (options.shouldPersist && !options.shouldPersist()) {
      throw new Error('Local workspace activation was superseded before registration.');
    }
    const workspaceRoot = normalizeLocalWorkspaceRoot(workspacePath);
    const workspaceKey = buildLocalWorkspaceKey(workspaceRoot);
    const referenced = this.findLocal(row => normalizeLocalWorkspaceRoot(row.workspaceRoot) === workspaceRoot);
    const registrationKey = referenced && Object.hasOwn(referenced, 'runtimeWorkspaceKey')
      ? referenced.runtimeWorkspaceKey : workspaceKey;
    const archiveRevision = options.expectedArchiveUpdatedAt !== undefined ? options.expectedArchiveUpdatedAt
      : referenced && Object.hasOwn(referenced, 'registrationArchiveUpdatedAt') ? referenced.registrationArchiveUpdatedAt : undefined;
    const expectedWorkspaceId = options.allowWorkspaceIdentityChange ? undefined : options.expectedWorkspaceId
      ?? (referenced && Object.hasOwn(referenced, 'runtimeWorkspaceKey') ? referenced.id : undefined);
    const removedAtStart = (this.records().get('removedWorkspaces') ?? [])
      .find(workspace => normalizeLocalWorkspaceRoot(workspace.workspaceRoot) === workspaceRoot);
    const removedBefore = removedAtStart ? structuredClone(removedAtStart) : undefined;
    const userBefore = this.getAuthenticatedUserId();
    // A verified link revision applies to its first activation attempt only.
    // Keeping it after a failed request can make every later ordinary open stale.
    if (referenced && Object.hasOwn(referenced, 'registrationArchiveUpdatedAt')) {
      if (options.shouldPersist && !options.shouldPersist()) throw new Error('Local workspace activation was superseded.');
      this.writeWorkspaces(this.readWorkspaces().map(row => {
        if (row.id !== referenced.id || row.kind !== 'local') return row;
        const record = { ...row };
        delete record.registrationArchiveUpdatedAt;
        return record;
      }));
    }
    const binding = resolveWorkspaceBinding({
      cwd: workspaceRoot,
      workspaceRoot,
      workspaceKey,
      workspaceSource: 'local',
      hostClient: 'desktop',
      clientName: 'Cairnly Desktop',
      platform: process.platform,
      shell: localAgentShell(),
      skillsPaths: [],
    });

    const response = await registerWorkspace(runtimeUrl, {
      workspace_root: workspaceRoot,
      workspace_key: registrationKey ?? undefined,
      cwd: binding.cwd,
      client_context: binding.clientContext as unknown as Record<string, unknown>,
      mcp_config_path: binding.mcpConfigPath,
      ...(archiveRevision !== undefined ? { expected_archive_updated_at: archiveRevision } : {}),
      ...(options.restoreArchived ? { restore_archived: true } : {}),
    });

    if (options.shouldPersist && !options.shouldPersist()) {
      throw new Error('Local workspace activation was superseded before persistence.');
    }

    if (expectedWorkspaceId && response.workspace_id !== expectedWorkspaceId) {
      // A project pinned only by its own record (added from a chat link or by
      // Space Assistant) re-keys like any project when the Runtime no longer
      // has its registration, e.g. after a data reset; its old chats went with
      // it. A caller's explicit expectation, or a registration that still
      // exists, is a real identity conflict.
      if (options.expectedWorkspaceId !== undefined || await this.runtimeHasWorkspace(runtimeUrl, expectedWorkspaceId)) {
        throw new Error('Workspace identity changed before persistence.');
      }
    }

    if (!isRuntimeWorkspaceId(response.workspace_id)) {
      throw new Error(`Runtime returned malformed workspace id: ${response.workspace_id}`);
    }

    if (options.shouldPersist && !options.shouldPersist()) {
      throw new Error('Local workspace activation was superseded before persistence.');
    }

    const now = new Date().toISOString();
    const existing = this.readWorkspaces();
    const removed = (this.records().get('removedWorkspaces') ?? []).find(workspace =>
      workspace.id === response.workspace_id && normalizeLocalWorkspaceRoot(workspace.workspaceRoot) === workspaceRoot);
    if (removed && (!isDeepStrictEqual(removed, removedBefore) || this.getAuthenticatedUserId() !== userBefore)) {
      throw new Error('Archived workspace changed before re-adding its folder.');
    }
    // The folder can be listed twice: under the id the runtime just returned
    // and, from an older key, under another. That record is about to be
    // replaced too, so what the user chose on it is kept (moved-workspaces.ts).
    const byId = this.findLocal((w) => w.id === response.workspace_id);
    const byKey = this.findLocal((w) => w.workspaceKey === workspaceKey);
    const prior = (byId && byKey && byId !== byKey ? mergeWorkspaceRecords(byId, byKey) : (byId ?? byKey)) ?? removed;
    const nextLabel = label?.trim() || prior?.label || defaultWorkspaceLabel(workspaceRoot);
    const appearance = prior ? prior.appearance : normalizeWorkspaceAppearance(options.initialMetadata?.appearance);
    const record: StoredLocalWorkspace = {
      id: response.workspace_id,
      kind: 'local',
      label: nextLabel,
      workspaceRoot,
      workspaceKey,
      ...(prior && Object.hasOwn(prior, 'runtimeWorkspaceKey') ? { runtimeWorkspaceKey: prior.runtimeWorkspaceKey } : {}),
      createdAt: prior?.createdAt ?? now,
      updatedAt: options.preserveUpdatedAt && prior ? prior.updatedAt : now,
      explorationCategory: options.explorationCategory ?? prior?.explorationCategory,
      isProjectless: options.isProjectless ?? prior?.isProjectless,
      worktree: prior ? prior.worktree : options.initialMetadata?.worktree ?? undefined,
      ...(prior?.worktreeMetadataSource === 'runtime' || (!prior && options.initialMetadata?.worktree)
        ? { worktreeMetadataSource: 'runtime' as const } : {}),
      // Re-registering a folder must not reset the user's chosen identity.
      ...(appearance ? { appearance } : {}),
    };
    const next = existing.filter((w) => !(
      (w.kind === 'local' && (w.id === record.id || w.workspaceKey === record.workspaceKey))
    ));
    const replaced = existing
      .filter((w) => w.kind === 'local' && w.id !== record.id && w.workspaceKey === record.workspaceKey)
      .map((w) => w.id);
    this.writeWorkspaces([...next, record]);
    this.announceReplacedIds(replaced, record.id);
    // A deleted project added back is no longer in the recycle bin.
    forgetRemovedLocalWorkspaceRecords(this.records(), { id: record.id, workspaceKey: record.workspaceKey });

    return toManagedLocal(record);
  }

  /** Whether the Runtime still has a workspace registration. */
  private async runtimeHasWorkspace(runtimeUrl: string, workspaceId: string): Promise<boolean> {
    try {
      await runtimeJson(runtimeUrl, `/api/workspaces/${encodeURIComponent(workspaceId)}`);
      return true;
    } catch (error) {
      if (isRuntimeError(error) && error.status === 404) return false;
      throw error;
    }
  }

  /**
   * Register an SSH remote workspace with the (tunnelled) remote runtime
   * and persist the record. Caller must have a live tunnel and a
   * `runtimeUrl` that resolves to the remote daemon.
   */
  async activateRemoteWorkspace(
    config: StoredRemoteWorkspace,
    runtimeUrl: string,
    options: {
      shouldPersist?: () => boolean;
      environment: RemoteWorkspaceEnvironment;
    },
  ): Promise<ManagedWorkspaceBinding> {
    const remoteRoot = normalizeRemoteWorkspaceRoot(config.remoteRoot);
    const workspaceKey = buildRemoteWorkspaceKey({
      host: config.host,
      user: config.user,
      port: config.port,
      remoteRoot,
      identityFile: config.identityFile,
      configAlias: config.configAlias,
    });
    const nextLabel = config.label?.trim() || defaultWorkspaceLabel(remoteRoot);
    const binding = resolveRemoteWorkspaceBinding({
      cwd: remoteRoot,
      workspaceRoot: remoteRoot,
      workspaceKey,
      remoteHost: config.host,
      remoteUser: config.user,
      remotePort: config.port,
      remotePath: remoteRoot,
      hostClient: 'desktop',
      clientName: 'Cairnly Desktop',
      platform: options.environment.platform,
      shell: options.environment.shell,
    });

    const response = await registerWorkspace(runtimeUrl, {
      workspace_root: remoteRoot,
      workspace_key: workspaceKey,
      cwd: binding.cwd,
      client_context: binding.clientContext as unknown as Record<string, unknown>,
      mcp_config_path: binding.mcpConfigPath,
    });

    if (!isRuntimeWorkspaceId(response.workspace_id)) {
      throw new Error(`Runtime returned malformed workspace id: ${response.workspace_id}`);
    }
    return await this.workspacePersistence.runExclusive(() => {
      if (options.shouldPersist && !options.shouldPersist()) {
        throw new Error('Remote workspace activation was superseded before persistence.');
      }

      const now = new Date().toISOString();
      const existing = this.readWorkspaces();
      const byId = existing.find((w): w is StoredRemoteWorkspace => w.kind === 'ssh' && w.id === response.workspace_id);
      const byKey = existing.find((w): w is StoredRemoteWorkspace => w.kind === 'ssh' && w.workspaceKey === workspaceKey);
      const prior = byId && byKey && byId !== byKey ? mergeWorkspaceRecords(byId, byKey) : (byId ?? byKey);
      // Another record already holds the id the runtime returned (a fold): it
      // carries the project on, taking from the one being activated only what
      // it lacks, as a local registration does (moved-workspaces.ts).
      const survivor = prior && byId && byId.id !== config.id ? mergeWorkspaceRecords(prior, config) : null;
      const record: StoredRemoteWorkspace = {
        id: response.workspace_id,
        kind: 'ssh',
        label: survivor ? survivor.label : nextLabel,
        workspaceRoot: remoteRoot,
        workspaceKey,
        host: config.host,
        user: config.user,
        port: config.port,
        remoteRoot,
        identityFile: config.identityFile,
        configAlias: config.configAlias,
        worktree: config.worktree ?? prior?.worktree,
        createdAt: (survivor ?? prior)?.createdAt ?? now,
        updatedAt: now,
      };
      // Re-registering a folder, including under a new id, must not reset the
      // project's chosen look or move it out of its Space.
      const appearance = survivor ? survivor.appearance : config.appearance ?? prior?.appearance;
      if (appearance) record.appearance = appearance;
      const spaceId = survivor ? survivor.spaceId ?? config.spaceId : config.spaceId ?? prior?.spaceId;
      if (spaceId) record.spaceId = spaceId;
      const next = existing.filter((w) => !(
        (w.kind === 'ssh' && (w.id === record.id || w.workspaceKey === record.workspaceKey))
      ));
      const replaced = existing
        .filter((w) => w.kind === 'ssh' && w.id !== record.id && w.workspaceKey === record.workspaceKey)
        .map((w) => w.id);
      this.writeWorkspaces([...next, record]);
      this.announceReplacedIds(replaced, record.id);
      if (config.id !== record.id && this.store.get('lastActiveWorkspaceId') === config.id) {
        this.store.set('lastActiveWorkspaceId', record.id);
      }

      return toManagedRemote(record, options.environment);
    });
  }

  getRemoteBinding(workspace: StoredRemoteWorkspace): ManagedWorkspaceBinding {
    return toManagedRemote(workspace);
  }

  /** Stored chat ID for a workspace scope. */
  getStoredChatId(chatStorageKey: string): string | null {
    const chatIds = this.store.get('chatIds');
    return chatIds[chatStorageKey] ?? null;
  }

  storeChatId(chatStorageKey: string, chatId: string): void {
    const chatIds = this.store.get('chatIds');
    chatIds[chatStorageKey] = chatId;
    this.store.set('chatIds', chatIds);
  }
}
