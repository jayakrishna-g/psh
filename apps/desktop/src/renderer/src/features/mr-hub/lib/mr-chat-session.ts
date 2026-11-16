import { createStore } from 'zustand/vanilla';
import type { QueryClient } from '@tanstack/react-query';
import type { SpaceRuntimeOwner } from '../../../../../shared/space-types';
import { getSpaceIntegrationRevision } from '../../../lib/space-integration-cache';
import type { MrChatAction, MrChatContext } from './mr-chat-context';

export type MrChatSessionTarget = { spaceId: string; workspaceId: string; chatId: string };
type PendingAction = { action: MrChatAction; isCurrent: () => boolean };
export type MrChatSessionEntry = { target: MrChatSessionTarget; owner: SpaceRuntimeOwner; gitlabRevision: number; context: MrChatContext; pending?: PendingAction & { expiresAt: number } };
type MrChatSessionState = {
  entries: ReadonlyMap<string, MrChatSessionEntry>;
  enqueue: (target: MrChatSessionTarget, owner: SpaceRuntimeOwner, context: MrChatContext, gitlabRevision: number, pending?: PendingAction) => void;
  consume: (key: string, expected: MrChatSessionEntry) => boolean;
  isCredentialCurrent: (entry: MrChatSessionEntry) => boolean;
  pruneCredentials: () => void;
  prune: (spaces: Array<{ id: string; workspaceIds: string[] }>) => void;
};
export const mrChatSessionKey = (target: MrChatSessionTarget) => JSON.stringify([target.spaceId, target.workspaceId, target.chatId]);
export function pendingMrAction(entry: MrChatSessionEntry, owner: SpaceRuntimeOwner): MrChatAction | null {
  return entry.pending && entry.pending.expiresAt > Date.now() && entry.pending.isCurrent() && entry.owner.accountId === owner.accountId
    && entry.owner.runtimeUrl === owner.runtimeUrl && entry.owner.generation === owner.generation
    ? entry.pending.action : null;
}

/** An account-session's explicit MR selections and one-shot intents, not a server cache. */
export function createMrChatSession(queryClient: QueryClient) {
  const isCredentialCurrent = (entry: Pick<MrChatSessionEntry, 'target' | 'owner' | 'gitlabRevision'>) =>
    getSpaceIntegrationRevision(queryClient, { accountId: entry.owner.accountId, spaceId: entry.target.spaceId, service: 'gitlab' }) === entry.gitlabRevision;
  return createStore<MrChatSessionState>((set, get) => ({
    entries: new Map(),
    isCredentialCurrent,
    pruneCredentials() {
      const entries = new Map([...get().entries].filter(([, entry]) => isCredentialCurrent(entry)));
      if (entries.size !== get().entries.size) set({ entries });
    },
    enqueue(target, owner, context, gitlabRevision, pending) {
      // A late launch cannot recreate a reference retired by an identity change.
      if (!isCredentialCurrent({ target, owner, gitlabRevision })) return;
      const key = mrChatSessionKey(target);
      const entries = new Map(get().entries);
      // Retain only the user's selected MR reference. Logs and file rollups
      // belong to the verified Runtime query cache and are read at dispatch.
      const reference: MrChatContext = {
        projectId: context.projectId, iid: context.iid, title: context.title,
        webUrl: context.webUrl, sourceBranch: context.sourceBranch, targetBranch: context.targetBranch,
        headSha: context.headSha,
        pathWithNamespace: context.pathWithNamespace, draft: context.draft,
        checkoutPath: context.checkoutPath, checkoutHost: context.checkoutHost,
        started: true,
      };
      entries.delete(key);
      entries.set(key, { target: { ...target }, owner: { ...owner }, gitlabRevision, context: reference,
        pending: pending ? { ...pending, expiresAt: Date.now() + 30_000 } : undefined });
      if (entries.size > 100) entries.delete(entries.keys().next().value!);
      set({ entries });
    },
    consume(key, expected) {
      if (get().entries.get(key) !== expected || !isCredentialCurrent(expected)) return false;
      const entries = new Map(get().entries);
      entries.set(key, { ...expected, context: { ...expected.context, started: true }, pending: undefined });
      set({ entries });
      return true;
    },
    prune(spaces) {
      const entries = new Map([...get().entries].filter(([, entry]) => spaces.some(space =>
        space.id === entry.target.spaceId && space.workspaceIds.includes(entry.target.workspaceId))));
      if (entries.size !== get().entries.size) set({ entries });
    },
  }));
}
