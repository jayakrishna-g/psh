import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import type { TurnCompletedNotificationEvent } from "@shared/notification-events";
import type { TrayChatActivityItem } from "@shared/runtime-host-types";

export type ChatActivity = {
  workspaceId: string | null;
  /** Title when the turn completed, so lists can name chats they never fetched. */
  chatTitle: string | null;
  lastCompletedId: string;
  lastCompletedAt: number;
  lastReadId: string | null;
};

const MAX_ACTIVITY_ENTRIES = 500;
const MAX_STORED_TITLE_LENGTH = 200;
const STORAGE_KEY = "cairnly:renderer:unread-chats:v1";
let currentUserId: string | null | undefined;

function accountStorageKey(userId: string | null): string {
  return `${STORAGE_KEY}:${userId === null ? "signed-out" : encodeURIComponent(userId)}`;
}

/**
 * Before per-account keys, one key held the cursors. The first account to read
 * its own key after the upgrade adopts that record, and the old key, which
 * names chats, is deleted. Account keys are only read inside the storage lock.
 */
function readUnreadStorage(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  key: string,
): string | null {
  const value = storage.getItem(key);
  if (key === STORAGE_KEY || key === accountStorageKey(null)) return value;
  const legacy = storage.getItem(STORAGE_KEY);
  if (legacy === null) return value;
  if (value === null) storage.setItem(key, legacy);
  storage.removeItem(STORAGE_KEY);
  return value ?? legacy;
}
let scopeGeneration = 0;
let suppressStorageWrite = false;

type UnreadState = {
  activities: Record<string, ChatActivity>;
  revision: number;
  scopeUserId: string | null;
  scopeReady: boolean;
  setUserId: (userId: string | null) => void | Promise<void>;
  recordCompletion: (
    event: TurnCompletedNotificationEvent,
    markRead: boolean,
  ) => void | Promise<void>;
  hasCompletion: (chatId: string, completionId: string) => boolean;
  markRead: (
    chatId: string,
    workspaceId?: string | null,
  ) => void | Promise<void>;
  removeChat: (chatId: string) => void | Promise<void>;
  removeWorkspace: (
    workspaceId: string,
    chatIds?: Iterable<string>,
  ) => void | Promise<void>;
  /** A project now goes by another id; its chats' cursors follow it. */
  renameWorkspace: (from: string, to: string) => void | Promise<void>;
};

/** Serialize renderer-owned cursor writes, not Runtime state or another task store. */
function withUnreadStorageLock(
  operation: () => void,
  refresh = true,
): void | Promise<void> {
  const generation = scopeGeneration;
  const key = useUnreadChatsStore.persist?.getOptions().name ?? STORAGE_KEY;
  const current = () =>
    generation === scopeGeneration && currentUserId !== null;
  if (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    navigator.locks
  ) {
    return navigator.locks
      .request(key, async () => {
        if (!current()) return;
        // Read inside the cross-window lock: a stale renderer must not overwrite
        // another window's completion/read/removal with its cached snapshot.
        if (refresh) await useUnreadChatsStore.persist?.rehydrate();
        if (current()) operation();
      })
      .then(() => {})
      .catch((error) =>
        console.error("[notifications] activity storage failed", error),
      );
  }
  if (typeof window !== "undefined" && refresh) {
    // Older/non-secure preview environments can restore a single renderer.
    // Deployed Electron uses Web Locks for the cross-window guarantee above.
    return Promise.resolve(useUnreadChatsStore.persist?.rehydrate())
      .then(() => {
        if (current()) operation();
      })
      .catch((error) =>
        console.error("[notifications] activity storage failed", error),
      );
  }
  // Non-browser consumers/tests have a single store. Electron's Chromium
  // renderer uses Web Locks; no main-process cache or durable owner is added.
  if (current()) operation();
}

export function installUnreadActivityStorageSync(
  target: Pick<Window, "addEventListener" | "removeEventListener">,
): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === useUnreadChatsStore.persist?.getOptions().name) {
      void withUnreadStorageLock(() => {}, true);
    }
  };
  target.addEventListener("storage", onStorage as EventListener);
  return () =>
    target.removeEventListener("storage", onStorage as EventListener);
}

type LegacyUnreadState = {
  unread?: Record<string, true>;
  activities?: Record<string, unknown>;
};

export function isChatActivityUnread(
  activity: ChatActivity | null | undefined,
): boolean {
  return Boolean(activity && activity.lastCompletedId !== activity.lastReadId);
}

export function countUnreadChatActivities(
  activities: Record<string, ChatActivity>,
): number {
  return Object.values(activities).reduce(
    (count, activity) => count + (isChatActivityUnread(activity) ? 1 : 0),
    0,
  );
}

export function listUnreadChatActivities(
  activities: Record<string, ChatActivity>,
): TrayChatActivityItem[] {
  return Object.entries(activities)
    .filter(([, activity]) => isChatActivityUnread(activity))
    .sort(([, left], [, right]) => right.lastCompletedAt - left.lastCompletedAt)
    .map(([chatId, activity]) => ({
      chatId,
      workspaceId: activity.workspaceId,
      title: activity.chatTitle,
    }));
}

function storedTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const title = value.trim();
  return title ? title.slice(0, MAX_STORED_TITLE_LENGTH) : undefined;
}

export function pruneChatActivitiesForStorage(
  activities: Record<string, ChatActivity>,
): Record<string, ChatActivity> {
  const entries = Object.entries(activities);
  if (entries.length <= MAX_ACTIVITY_ENTRIES) return activities;
  return Object.fromEntries(
    entries
      .sort(
        ([, left], [, right]) => right.lastCompletedAt - left.lastCompletedAt,
      )
      .slice(0, MAX_ACTIVITY_ENTRIES),
  );
}

function normalizeChatActivity(value: unknown): ChatActivity | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<ChatActivity> & {
    lastOutcome?: { type?: unknown; id?: unknown; occurredAt?: unknown };
    lastReadOutcome?: { type?: unknown; id?: unknown } | null;
  };
  const completionId =
    typeof candidate.lastCompletedId === "string"
      ? candidate.lastCompletedId
      : candidate.lastOutcome?.type === "turn.completed" &&
          typeof candidate.lastOutcome.id === "string"
        ? candidate.lastOutcome.id
        : null;
  if (!completionId) return null;
  const completedAt =
    typeof candidate.lastCompletedAt === "number" &&
    Number.isFinite(candidate.lastCompletedAt)
      ? candidate.lastCompletedAt
      : typeof candidate.lastOutcome?.occurredAt === "number" &&
          Number.isFinite(candidate.lastOutcome.occurredAt)
        ? candidate.lastOutcome.occurredAt
        : 0;
  const readId =
    typeof candidate.lastReadId === "string"
      ? candidate.lastReadId
      : candidate.lastReadOutcome?.type === "turn.completed" &&
          typeof candidate.lastReadOutcome.id === "string"
        ? candidate.lastReadOutcome.id
        : null;
  return {
    workspaceId:
      typeof candidate.workspaceId === "string" ? candidate.workspaceId : null,
    chatTitle: storedTitle(candidate.chatTitle) ?? null,
    lastCompletedId: completionId,
    lastCompletedAt: completedAt,
    lastReadId: readId,
  };
}

export function migrateUnreadStateForStorage(
  value: unknown,
): Pick<UnreadState, "activities"> {
  const persisted = (value ?? {}) as LegacyUnreadState;
  if (persisted.activities && typeof persisted.activities === "object") {
    const activities: Record<string, ChatActivity> = {};
    for (const [chatId, activity] of Object.entries(persisted.activities)) {
      const normalized = normalizeChatActivity(activity);
      if (normalized) activities[chatId] = normalized;
    }
    return { activities: pruneChatActivitiesForStorage(activities) };
  }

  const activities: Record<string, ChatActivity> = {};
  for (const [chatId, unread] of Object.entries(persisted.unread ?? {})) {
    if (unread !== true) continue;
    activities[chatId] = {
      workspaceId: null,
      chatTitle: null,
      lastCompletedId: `legacy:${chatId}`,
      lastCompletedAt: 0,
      lastReadId: null,
    };
  }
  return { activities };
}

function sameChatActivities(
  next: Record<string, ChatActivity>,
  current: Record<string, ChatActivity>,
): boolean {
  const chatIds = Object.keys(next);
  if (chatIds.length !== Object.keys(current).length) return false;
  return chatIds.every((chatId) => {
    const a = next[chatId];
    const b = current[chatId];
    return (
      b !== undefined &&
      a.workspaceId === b.workspaceId &&
      a.chatTitle === b.chatTitle &&
      a.lastCompletedId === b.lastCompletedId &&
      a.lastCompletedAt === b.lastCompletedAt &&
      a.lastReadId === b.lastReadId
    );
  });
}

export const useUnreadChatsStore = create<UnreadState>()(
  persist(
    (set, get) => ({
      activities: {},
      revision: 0,
      scopeUserId: null,
      scopeReady: false,
      setUserId: (userId) => {
        if (currentUserId === userId) return;
        currentUserId = userId;
        scopeGeneration++;
        // Clear visible account data synchronously, without overwriting either
        // account's persisted cursors. Pending old-account locks are invalidated.
        suppressStorageWrite = true;
        try {
          set({
            activities: {},
            revision: 0,
            scopeUserId: userId,
            scopeReady: false,
          });
        } finally {
          suppressStorageWrite = false;
        }
        useUnreadChatsStore.persist?.setOptions({
          name: accountStorageKey(userId),
        });
        if (userId === null) return;
        return withUnreadStorageLock(() => {
          suppressStorageWrite = true;
          try {
            set({ scopeReady: true });
          } finally {
            suppressStorageWrite = false;
          }
        });
      },
      recordCompletion: (event, markRead) =>
        withUnreadStorageLock(() => {
          const state = get();
          const current = state.activities[event.chatId];
          if (current?.lastCompletedId === event.id) {
            if (markRead && current.lastReadId !== event.id) {
              set({
                revision: state.revision + 1,
                activities: {
                  ...state.activities,
                  [event.chatId]: { ...current, lastReadId: event.id },
                },
              });
            }
            return;
          }
          if (current && event.occurredAt < current.lastCompletedAt) return;
          const next: ChatActivity = {
            workspaceId: event.workspaceId ?? current?.workspaceId ?? null,
            chatTitle: storedTitle(event.chatTitle) ?? current?.chatTitle ?? null,
            lastCompletedId: event.id,
            lastCompletedAt: event.occurredAt,
            lastReadId: markRead ? event.id : (current?.lastReadId ?? null),
          };
          set({
            revision: state.revision + 1,
            activities: pruneChatActivitiesForStorage({
              ...state.activities,
              [event.chatId]: next,
            }),
          });
        }),
      hasCompletion: (chatId, completionId) =>
        get().activities[chatId]?.lastCompletedId === completionId,
      markRead: (chatId, workspaceId) => {
        // Read exactly what was displayed, not a newer turn that arrived while
        // this window was waiting for the shared storage lock.
        const displayed = get().activities[chatId];
        const completionId = displayed?.lastCompletedId;
        if (
          !completionId ||
          displayed.lastReadId === completionId ||
          (workspaceId &&
            displayed.workspaceId &&
            displayed.workspaceId !== workspaceId)
        )
          return;
        return withUnreadStorageLock(() => {
          const state = get();
          const current = state.activities[chatId];
          if (
            !current ||
            current.lastCompletedId !== completionId ||
            (workspaceId &&
              current.workspaceId &&
              current.workspaceId !== workspaceId)
          )
            return;
          const nextWorkspaceId = workspaceId ?? current.workspaceId;
          if (
            current.lastReadId === current.lastCompletedId &&
            current.workspaceId === nextWorkspaceId
          )
            return;
          set({
            revision: state.revision + 1,
            activities: {
              ...state.activities,
              [chatId]: {
                ...current,
                workspaceId: nextWorkspaceId,
                lastReadId: current.lastCompletedId,
              },
            },
          });
        });
      },
      removeChat: (chatId) =>
        withUnreadStorageLock(() => {
          const state = get();
          if (!state.activities[chatId]) return;
          const activities = { ...state.activities };
          delete activities[chatId];
          set({ activities, revision: state.revision + 1 });
        }),
      removeWorkspace: (workspaceId, chatIds = []) =>
        withUnreadStorageLock(() => {
          const state = get();
          const workspaceChatIds = new Set(chatIds);
          const activities = Object.fromEntries(
            Object.entries(state.activities).filter(
              ([chatId, activity]) =>
                activity.workspaceId !== workspaceId &&
                !(
                  activity.workspaceId === null && workspaceChatIds.has(chatId)
                ),
            ),
          );
          if (
            Object.keys(activities).length ===
            Object.keys(state.activities).length
          )
            return;
          set({ activities, revision: state.revision + 1 });
        }),
      renameWorkspace: (from, to) =>
        withUnreadStorageLock(() => {
          const state = get();
          // markRead skips a cursor filed under another project, so one left
          // on the old id would keep its chat unread for good.
          if (!Object.values(state.activities).some((activity) => activity.workspaceId === from)) return;
          const activities = Object.fromEntries(
            Object.entries(state.activities).map(([chatId, activity]) => [
              chatId,
              activity.workspaceId === from ? { ...activity, workspaceId: to } : activity,
            ]),
          );
          set({ activities, revision: state.revision + 1 });
        }),
    }),
    {
      name: STORAGE_KEY,
      version: 4,
      storage: createJSONStorage(() => {
        const storage = localStorage;
        return {
          getItem: (key) => readUnreadStorage(storage, key),
          setItem: (key, value) => {
            if (!suppressStorageWrite) storage.setItem(key, value);
          },
          removeItem: (key) => storage.removeItem(key),
        };
      }),
      migrate: (persisted) =>
        migrateUnreadStateForStorage(persisted) as UnreadState,
      merge: (persisted, current) => {
        const { activities } = migrateUnreadStateForStorage(persisted);
        return {
          ...current,
          // Every locked write rereads storage first. Keep the object when
          // nothing changed, so subscribers neither re-render nor republish.
          activities: sameChatActivities(activities, current.activities)
            ? current.activities
            : activities,
          revision:
            Number.isSafeInteger(
              (persisted as Partial<UnreadState> | undefined)?.revision,
            ) && (persisted as Partial<UnreadState>).revision! >= 0
              ? (persisted as UnreadState).revision
              : 0,
        };
      },
      partialize: (state) =>
        ({
          activities: state.activities,
          revision: state.revision,
        }) as UnreadState,
    },
  ),
);

export function useIsChatUnread(chatId: string | null | undefined): boolean {
  return useUnreadChatsStore((state) =>
    chatId ? isChatActivityUnread(state.activities[chatId]) : false,
  );
}
