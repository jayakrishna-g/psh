/**
 * Restoring and erasing the recycle bin's deleted local workspaces.
 *
 * Deleting a project keeps its record whole (config/store.ts). Restoring puts
 * the record back and registers the folder again: the runtime kept the chats
 * under the same id, so they come back with it. Deleting it for good asks the
 * runtime to drop its chats and data, and forgets the record.
 */

import { isDeepStrictEqual } from 'node:util';

import {
  forgetRemovedLocalWorkspaceRecords,
  getRemovedLocalWorkspaceRecord,
  type StoreLike,
} from '../config/store.js';

export async function restoreRemovedLocalWorkspace<T>(
  store: StoreLike,
  workspaceId: string,
  deps: {
    folderExists: (path: string) => boolean;
    shouldPersist?: () => boolean;
    /** Registers the folder, checking the supplied guard before persisting its record. */
    register: (workspaceRoot: string, shouldPersist: () => boolean) => Promise<T>;
  },
): Promise<T> {
  const requireCurrent = () => {
    if (deps.shouldPersist && !deps.shouldPersist()) {
      throw new Error('Workspace restoration was superseded before persistence.');
    }
  };
  requireCurrent();
  const removedRecord = getRemovedLocalWorkspaceRecord(store, workspaceId);
  // A chat link's one-shot archive revision is stale here: the caller supplies
  // a revision bound to the navigation or explicit restoration. Dropping it
  // keeps the inserted row unchanged so a failed attempt can roll back exactly.
  const { removedAt: _removedAt, ...record } = removedRecord;
  delete record.registrationArchiveUpdatedAt;
  const shouldPersist = () => (!deps.shouldPersist || deps.shouldPersist())
    && (store.get('removedWorkspaces') ?? []).some(entry => isDeepStrictEqual(entry, removedRecord));
  if (!deps.folderExists(record.workspaceRoot)) {
    throw new Error(`The folder ${record.workspaceRoot} no longer exists, so the project cannot come back.`);
  }
  const listedWithout = () => (store.get('workspaces') ?? []).filter((workspace) => workspace.id !== record.id);
  // Back in the list first, so registering keeps its name, look and age.
  store.set('workspaces', [...listedWithout(), record]);
  try {
    // Registering also takes it out of the recycle bin.
    const result = await deps.register(record.workspaceRoot, shouldPersist);
    requireCurrent();
    return result;
  } catch (error) {
    // Registration can overlap an auth switch or a newer navigation edit.
    // Remove only the record this attempt inserted, preserving its successor.
    store.set('workspaces', (store.get('workspaces') ?? []).filter((workspace) => !isDeepStrictEqual(workspace, record)));
    throw error;
  }
}

export async function purgeRemovedLocalWorkspace(
  store: StoreLike,
  workspaceId: string,
  deleteRuntimeWorkspace: (workspaceId: string) => Promise<void>,
): Promise<void> {
  getRemovedLocalWorkspaceRecord(store, workspaceId);
  // A project added back since is live again: leave its runtime data alone.
  if (!(store.get('workspaces') ?? []).some((workspace) => workspace.id === workspaceId)) {
    await deleteRuntimeWorkspace(workspaceId);
  }
  forgetRemovedLocalWorkspaceRecords(store, { id: workspaceId });
}
