/**
 * Following a local workspace the runtime folded into another one.
 *
 * At startup the runtime folds duplicate registrations of one folder into a
 * single row, moves the chats onto it and deletes the rest (issue #335). A
 * record still holding a deleted id lists no chats, so the project looks
 * empty in the sidebar while its chats sit under the surviving id. The
 * runtime answers such an id with `workspace_not_found` and `moved_to`; this
 * swaps the record over, but only to a workspace of the same folder.
 */

import { isRuntimeError, type WorkspaceSummaryResponse } from 'cairnly-runtime-bindings/api';
import {
  defaultWorkspaceLabel,
  normalizeLocalWorkspaceRoot,
  normalizeRemoteWorkspaceRoot,
  type StoredLocalWorkspace,
  type StoredWorkspace,
  type StoreLike,
} from '../config/store.js';

/** Where a folded workspace went, read from the runtime's 404; else null. */
export function movedToFromError(error: unknown): string | null {
  if (!isRuntimeError(error) || error.status !== 404 || error.code !== 'workspace_not_found') return null;
  const movedTo = (error.details as { moved_to?: unknown } | undefined)?.moved_to;
  return typeof movedTo === 'string' && movedTo ? movedTo : null;
}

/**
 * Whether two local folder paths name the same folder. Windows paths are
 * case-insensitive, and the runtime reports a folder in its on-disk case
 * while a record keeps the case it was picked with.
 */
export function sameLocalWorkspaceRoot(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const left = normalizeLocalWorkspaceRoot(a);
  const right = normalizeLocalWorkspaceRoot(b);
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * One record for a project that was listed under two ids. The survivor keeps
 * its own fields; what the user chose only on the dropped record -- its look,
 * or a name other than the folder's -- carries over instead of vanishing.
 */
export function mergeWorkspaceRecords<T extends StoredWorkspace>(survivor: T, dropped: StoredWorkspace): T {
  const renamedOnlyDropped = survivor.label === defaultWorkspaceLabel(survivor.workspaceRoot)
    && dropped.label !== defaultWorkspaceLabel(dropped.workspaceRoot);
  const appearance = survivor.appearance ?? dropped.appearance;
  return {
    ...survivor,
    label: renamedOnlyDropped ? dropped.label : survivor.label,
    ...(appearance ? { appearance } : {}),
    createdAt: dropped.createdAt < survivor.createdAt ? dropped.createdAt : survivor.createdAt,
  };
}

/** How many project id changes are kept for renderers to replay. */
export const MAX_REMEMBERED_WORKSPACE_MOVES = 200;

/** Keep a project's id change for renderers that start later (newest last, bounded). */
export function rememberWorkspaceMove(store: StoreLike, move: WorkspaceIdMove, at = new Date().toISOString()): void {
  const moves = (store.get('workspaceIdMoves') ?? []).filter((kept) => kept.from !== move.from || kept.to !== move.to);
  store.set('workspaceIdMoves', [...moves, { ...move, at }].slice(-MAX_REMEMBERED_WORKSPACE_MOVES));
}

/** The project id changes renderers replay as they start, oldest first. */
export function rememberedWorkspaceMoves(store: StoreLike): WorkspaceIdMove[] {
  return (store.get('workspaceIdMoves') ?? []).map(({ from, to }) => ({ from, to }));
}

/** Rename a record's id everywhere the store remembers it. */
export function replaceLocalWorkspaceRecordId(store: StoreLike, oldId: string, newId: string): void {
  if (oldId === newId) return;
  const workspaces = store.get('workspaces') ?? [];
  const dropped = workspaces.find((workspace) => workspace.id === oldId);
  const alreadyListed = workspaces.some((workspace) => workspace.id === newId);
  if (dropped) {
    store.set('workspaces', alreadyListed
      // Both ids listed: the surviving record carries the project on.
      ? workspaces
        .filter((workspace) => workspace.id !== oldId)
        .map((workspace) => workspace.id === newId ? mergeWorkspaceRecords(workspace, dropped) : workspace)
      : workspaces.map((workspace) =>
        workspace.kind === 'local' && workspace.id === oldId ? { ...workspace, id: newId } : workspace));
  }
  renameWorkspaceReferences(store, oldId, newId);
  rememberWorkspaceMove(store, { from: oldId, to: newId });
}

/** Point the last-active selections (app-wide and per Space) at a project's new id. */
export function renameWorkspaceReferences(store: StoreLike, oldId: string, newId: string): void {
  if (store.get('lastActiveWorkspaceId') === oldId) store.set('lastActiveWorkspaceId', newId);
  const spaces = store.get('spaces') ?? [];
  if (spaces.some((space) => space.lastActiveWorkspaceId === oldId)) {
    store.set('spaces', spaces.map((space) =>
      space.lastActiveWorkspaceId === oldId ? { ...space, lastActiveWorkspaceId: newId } : space));
  }
}

export type WorkspaceIdMove = { from: string; to: string };

/** What a runtime's workspace listing says about one workspace. */
export type RegisteredWorkspace = { workspace_id: string; workspace_root: string };

/** Whether a remote runtime's listing has a workspace for this remote folder. */
export function listsRemoteFolder(registered: readonly RegisteredWorkspace[], remoteRoot: string): boolean {
  const root = normalizeRemoteWorkspaceRoot(remoteRoot);
  return registered.some((workspace) => normalizeRemoteWorkspaceRoot(workspace.workspace_root) === root);
}

/**
 * Re-register, by folder, every saved project whose id the runtime does not
 * list, and return the ones that came back under another id.
 *
 * Registration resolves a folder to its one workspace, so this heals a record
 * left on an id the runtime folded away, including folds from before the
 * runtime kept forwarding aliases, and does so for projects nobody has opened
 * since. Records the runtime still lists are left untouched.
 */
export async function reconcileWorkspaceIds<T extends { id: string }>(
  records: readonly T[],
  listRegistered: () => Promise<Iterable<RegisteredWorkspace>>,
  reregister: (record: T) => Promise<string>,
  onError: (record: T, error: unknown) => void = () => {},
  /** Narrows which unlisted records may be registered again (all, by default). */
  mayReregister: (record: T, registered: readonly RegisteredWorkspace[]) => boolean | Promise<boolean> = () => true,
): Promise<WorkspaceIdMove[]> {
  if (records.length === 0) return [];
  const registered = [...await listRegistered()];
  const registeredIds = new Set(registered.map((workspace) => workspace.workspace_id));
  const moves: WorkspaceIdMove[] = [];
  for (const record of records) {
    if (registeredIds.has(record.id)) continue;
    try {
      if (!await mayReregister(record, registered)) continue;
      const id = await reregister(record);
      if (id !== record.id) moves.push({ from: record.id, to: id });
    } catch (error) {
      onError(record, error);
    }
  }
  return moves;
}

/** Where the runtime says a workspace id was folded to, or null (still registered, unknown, or no forward). */
export async function runtimeMovedTo(
  workspaceId: string,
  getWorkspace: (workspaceId: string) => Promise<WorkspaceSummaryResponse>,
): Promise<string | null> {
  try {
    await getWorkspace(workspaceId);
    return null;
  } catch (error) {
    const movedTo = movedToFromError(error);
    if (movedTo) return movedTo;
    if (isRuntimeError(error) && error.status === 404) return null;
    throw error;
  }
}

/**
 * Swap a local record's id for the one the runtime folded it into.
 * Returns the new id, or null when nothing moved or the move cannot be trusted.
 */
export async function followMovedLocalWorkspace(
  store: StoreLike,
  workspaceId: string,
  getWorkspace: (workspaceId: string) => Promise<WorkspaceSummaryResponse>,
  replace: (oldId: string, newId: string) => void = (oldId, newId) => replaceLocalWorkspaceRecordId(store, oldId, newId),
): Promise<string | null> {
  const record = (store.get('workspaces') ?? []).find((workspace): workspace is StoredLocalWorkspace =>
    workspace.kind === 'local' && workspace.id === workspaceId);
  if (!record) return null;
  let movedTo: string | null;
  try {
    await getWorkspace(workspaceId);
    return null; // Still registered: nothing moved.
  } catch (error) {
    movedTo = movedToFromError(error);
  }
  if (!movedTo || movedTo === workspaceId) return null;
  // Asked of the runtime, not taken from the caller: only the same folder's
  // workspace may take over this record.
  const target = await getWorkspace(movedTo);
  if (!sameLocalWorkspaceRoot(target.workspace_root, record.workspaceRoot)) return null;
  replace(workspaceId, movedTo);
  return movedTo;
}
