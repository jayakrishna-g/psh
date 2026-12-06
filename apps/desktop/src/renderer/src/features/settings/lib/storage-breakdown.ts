/**
 * Settings → Storage's "This device": what Cairnly keeps on this computer by what
 * it is (chats by where they belong, worktrees, the runtime, logs) and which
 * chats a person can clean up. Pure: the page fetches the facts.
 */

import type { ChatFolderUsage, StorageUsageReport, WorktreeFolderUsage } from 'cairnly-runtime-bindings/storage';

export type DeviceSegmentId =
  | 'chats'
  | 'archived-chats'
  | 'removed-chats'
  | 'worktrees'
  | 'runtime'
  | 'logs'
  | 'other';

export const DEVICE_SEGMENT_ORDER: readonly DeviceSegmentId[] = [
  'chats',
  'archived-chats',
  'removed-chats',
  'worktrees',
  'runtime',
  'logs',
  'other',
];

/** Where a chat belongs: a project in the app, the Recycle bin, or a project the app no longer lists. */
export type ChatPlace = 'active' | 'archived' | 'removed-project';

/** What the runtime and the app know about the chats on disk. */
export type ChatFacts = {
  /** `chatKey`s of chats in the Recycle bin. */
  archived: ReadonlySet<string>;
  /** Projects the app lists, the no-project space included. */
  listedWorkspaceIds: ReadonlySet<string>;
  /** Projects in the Recycle bin. */
  removedWorkspaceIds: ReadonlySet<string>;
  /**
   * Projects the runtime lists chats for. Cairnly's own never are,
   * so one known here but not listed is a project the app no longer shows.
   */
  knownWorkspaceIds: ReadonlySet<string>;
};

export function chatKey(workspaceId: string, chatId: string): string {
  return `${workspaceId}/${chatId}`;
}

export function chatPlace(chat: Pick<ChatFolderUsage, 'workspaceId' | 'chatId'>, facts: ChatFacts): ChatPlace {
  if (facts.archived.has(chatKey(chat.workspaceId, chat.chatId))) return 'archived';
  if (facts.listedWorkspaceIds.has(chat.workspaceId)) return 'active';
  if (facts.removedWorkspaceIds.has(chat.workspaceId) || facts.knownWorkspaceIds.has(chat.workspaceId)) {
    return 'removed-project';
  }
  // Cairnly's own chats, and folders the runtime keeps no record of.
  return 'active';
}

export type DeviceBreakdown = {
  totalBytes: number;
  segments: Array<{ id: DeviceSegmentId; bytes: number }>;
};

/**
 * The data folder split by what it holds, plus the worktrees beside it. Chats
 * count as active until `facts` arrive; worktrees as nothing until measured.
 */
export function deviceBreakdown(
  report: StorageUsageReport,
  worktrees: readonly WorktreeFolderUsage[] | null,
  facts: ChatFacts | null,
): DeviceBreakdown {
  const bytes: Record<DeviceSegmentId, number> = {
    chats: 0,
    'archived-chats': 0,
    'removed-chats': 0,
    worktrees: 0,
    runtime: 0,
    logs: 0,
    other: 0,
  };
  for (const chat of report.chats) {
    const place = facts ? chatPlace(chat, facts) : 'active';
    bytes[place === 'archived' ? 'archived-chats' : place === 'removed-project' ? 'removed-chats' : 'chats'] += chat.bytes;
  }
  for (const category of report.categories) {
    if (category.id === 'runtime' || category.id === 'toolchain') bytes.runtime += category.bytes;
    if (category.id === 'logs') bytes.logs += category.bytes;
  }
  const chats = bytes.chats + bytes['archived-chats'] + bytes['removed-chats'];
  bytes.other = Math.max(0, report.totalBytes - chats - bytes.runtime - bytes.logs);
  bytes.worktrees = (worktrees ?? []).reduce((total, worktree) => total + worktree.bytes, 0);
  return {
    totalBytes: report.totalBytes + bytes.worktrees,
    segments: DEVICE_SEGMENT_ORDER.map((id) => ({ id, bytes: bytes[id] })),
  };
}

/** What the runtime says about one chat: enough to name it and tell how old it is. */
export type ChatRecord = {
  workspaceId: string;
  chatId: string;
  title: string | null;
  /** Last activity; for an archived chat, when it was archived. */
  updatedAt: string | null;
};

export type ChatCleanupRow = {
  key: string;
  workspaceId: string;
  chatId: string;
  title: string | null;
  /** The project's name; null for a project the app no longer has a name for. */
  projectLabel: string | null;
  place: ChatPlace;
  bytes: number;
  /** Last activity, or the folder's last change when the runtime gives none. */
  lastActiveAt: number | null;
};

/**
 * Chats that can be cleaned up, largest first: those on disk the runtime has a
 * record of (only those can be deleted through it).
 */
export function chatCleanupRows(
  chats: readonly ChatFolderUsage[],
  records: ReadonlyMap<string, ChatRecord>,
  facts: ChatFacts,
  labels: ReadonlyMap<string, string>,
): ChatCleanupRow[] {
  const rows: ChatCleanupRow[] = [];
  for (const chat of chats) {
    const key = chatKey(chat.workspaceId, chat.chatId);
    const record = records.get(key);
    if (!record) continue;
    const updated = record.updatedAt ? Date.parse(record.updatedAt) : NaN;
    rows.push({
      key,
      workspaceId: chat.workspaceId,
      chatId: chat.chatId,
      title: record.title,
      projectLabel: labels.get(chat.workspaceId) ?? null,
      place: chatPlace(chat, facts),
      bytes: chat.bytes,
      lastActiveAt: Number.isFinite(updated) ? updated : chat.modifiedAt,
    });
  }
  return rows.sort((left, right) => right.bytes - left.bytes);
}

/** A project the app lists in the active Space, for telling which worktree or chat is whose. */
export type SpaceProject = { id: string; label: string; root: string };

export type SpaceProjects = {
  /** The app's projects in the active Space; null until they are known. */
  listed: SpaceProject[] | null;
  /** Projects in the Recycle bin, which only this computer has. */
  removed: SpaceProject[];
};

export type ChatStorage = {
  /** Null until the projects are known. */
  facts: ChatFacts | null;
  records: ReadonlyMap<string, ChatRecord>;
  /** Project names: listed ones and those in the Recycle bin. */
  labels: ReadonlyMap<string, string>;
};

/**
 * Where each measured chat belongs. The runtime's report says which chats are
 * archived and which projects it knows; the app says which it still shows.
 * Chats in Cairnly's own workspaces stay Cairnly's: never archived, never
 * offered for cleanup, whatever status the runtime keeps them in.
 */
export function chatStorage(report: StorageUsageReport | undefined, projects: SpaceProjects): ChatStorage {
  const labels = new Map<string, string>();
  for (const project of projects.removed) labels.set(project.id, project.label);
  for (const project of projects.listed ?? []) labels.set(project.id, project.label);
  if (!report || !projects.listed) return { facts: null, records: new Map(), labels };
  const internal = new Set(report.workspaces.filter((workspace) => workspace.internal).map((workspace) => workspace.id));
  const records = new Map<string, ChatRecord>();
  const archived = new Set<string>();
  for (const chat of report.chats) {
    if (chat.status === null || internal.has(chat.workspaceId)) continue;
    const key = chatKey(chat.workspaceId, chat.chatId);
    if (chat.status === 'archived') archived.add(key);
    records.set(key, { workspaceId: chat.workspaceId, chatId: chat.chatId, title: chat.title, updatedAt: chat.updatedAt });
  }
  return {
    facts: {
      archived,
      listedWorkspaceIds: new Set(projects.listed.map((project) => project.id)),
      removedWorkspaceIds: new Set(projects.removed.map((project) => project.id)),
      knownWorkspaceIds: new Set(report.workspaces.filter((workspace) => !workspace.internal).map((workspace) => workspace.id)),
    },
    records,
    labels,
  };
}

/** Rows not active in the last `days` days; every row for `null`. */
export function inactiveFor(rows: readonly ChatCleanupRow[], days: number | null, now: number): ChatCleanupRow[] {
  if (days === null) return [...rows];
  const cutoff = now - days * 24 * 60 * 60 * 1000;
  return rows.filter((row) => row.lastActiveAt !== null && row.lastActiveAt < cutoff);
}
