import type {
  PetActivity,
  PetNotification,
  PetStreamActivity,
} from "./desktop-pet-types.js";
import type { TrayActivitySummary } from "./runtime-host-types.js";

const keyFor = (row: PetNotification) =>
  `${row.workspaceId}\u001f${row.chatId}`;

export function mergePetRuntimeActivity(
  activity: PetActivity,
  runtime: Pick<TrayActivitySummary, "running" | "waitingForInput">,
): PetActivity {
  const keys = runtime.running.filter((row) => row.workspaceId).map(keyFor);
  const base: PetActivity = {
    ...activity,
    working: keys.length > 0,
    workingChatKeys: keys,
    notifications: {
      unread: activity.notifications?.unread ?? [],
      waiting: runtime.waitingForInput.filter((row) => row.workspaceId),
    },
  };
  const projected = mergePetStreamActivity(base, {
    observedChatKeys: activity.observedChatKeys ?? [],
    workingChatKeys: activity.workingChatKeys ?? [],
    waiting: activity.notifications?.waiting ?? [],
  });
  return {
    ...projected,
    working:
      projected.working ||
      (activity.working && activity.workingChatKeys === undefined),
  };
}

export function mergePetStreamActivity(
  activity: PetActivity,
  local: Omit<PetStreamActivity, "invocationId"> | null,
): PetActivity {
  if (!local) return activity;
  const observed = new Set(local.observedChatKeys);
  const waiting = new Map(
    (activity.notifications?.waiting ?? [])
      .filter((row) => !observed.has(keyFor(row)))
      .map((row) => [keyFor(row), row]),
  );
  for (const row of local.waiting) waiting.set(keyFor(row), row);
  const notifications =
    activity.notifications || waiting.size
      ? {
          unread: (activity.notifications?.unread ?? []).filter(
            (row) => !waiting.has(keyFor(row)),
          ),
          waiting: [...waiting.values()],
        }
      : undefined;
  const working = new Set(
    (activity.workingChatKeys ?? []).filter((key) => !observed.has(key)),
  );
  for (const key of local.workingChatKeys) working.add(key);
  for (const key of waiting.keys()) working.delete(key);
  return {
    ...activity,
    working:
      working.size > 0 ||
      (activity.working && activity.workingChatKeys === undefined),
    workingChatKeys: [...working],
    ...(notifications
      ? {
          notifications,
          unreadCount:
            notifications.unread.length + notifications.waiting.length,
        }
      : {}),
  };
}
