import type { TrayActivitySummary, TrayChatActivityItem } from '../../shared/runtime-host-types.js';

/** The desktop-store keys the tray's Unread list persists in, written together. */
export type TrayUnreadStore = {
  get(key: 'trayUnreadChats' | 'trayUnreadOwner'): unknown;
  set(values: { trayUnreadChats: TrayChatActivityItem[]; trayUnreadOwner: string | null }): void;
};

/**
 * The tray's activity lists, always the signed-in account's. Unread rows are
 * kept across restarts for the account that published them and shown to no
 * other; Runtime rows wait for the next poll after an account change.
 */
export class TrayActivityState {
  private activity: TrayActivitySummary;

  constructor(
    private readonly store: TrayUnreadStore,
    userId: string | null,
    private readonly publish: (activity: TrayActivitySummary) => void,
  ) {
    this.activity = { unread: this.savedUnread(userId), running: [], waitingForInput: [] };
  }

  get summary(): TrayActivitySummary {
    return this.activity;
  }

  setUser(userId: string | null): void {
    const unread = this.savedUnread(userId);
    if (
      trayChatItemsEqual(unread, this.activity.unread)
      && this.activity.running.length === 0
      && this.activity.waitingForInput.length === 0
    ) return;
    this.activity = { unread, running: [], waitingForInput: [] };
    this.publish(this.activity);
  }

  setUnread(userId: string, chats: TrayChatActivityItem[]): void {
    const unread = normalizeTrayChatItems(chats);
    const changed = !trayChatItemsEqual(unread, this.activity.unread);
    if (changed || this.store.get('trayUnreadOwner') !== userId) {
      this.store.set({ trayUnreadChats: unread, trayUnreadOwner: userId });
    }
    if (!changed) return;
    this.activity = { ...this.activity, unread };
    this.publish(this.activity);
  }

  setRuntime(running: TrayChatActivityItem[], waitingForInput: TrayChatActivityItem[]): void {
    const nextRunning = normalizeTrayChatItems(running);
    const nextWaiting = normalizeTrayChatItems(waitingForInput);
    if (
      trayChatItemsEqual(nextRunning, this.activity.running)
      && trayChatItemsEqual(nextWaiting, this.activity.waitingForInput)
    ) return;
    this.activity = { ...this.activity, running: nextRunning, waitingForInput: nextWaiting };
    this.publish(this.activity);
  }

  private savedUnread(userId: string | null): TrayChatActivityItem[] {
    return userId !== null && this.store.get('trayUnreadOwner') === userId
      ? normalizeTrayChatItems(this.store.get('trayUnreadChats'))
      : [];
  }
}

function normalizeTrayChatItems(value: unknown): TrayChatActivityItem[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const candidate = item as Partial<TrayChatActivityItem>;
    if (typeof candidate.chatId !== 'string' || candidate.chatId.length === 0) return [];
    const workspaceId = typeof candidate.workspaceId === 'string' ? candidate.workspaceId : null;
    const key = `${workspaceId ?? ''}\0${candidate.chatId}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{
      chatId: candidate.chatId,
      workspaceId,
      title: typeof candidate.title === 'string' ? candidate.title : null,
    }];
  });
}

function trayChatItemsEqual(
  left: TrayChatActivityItem[],
  right: TrayChatActivityItem[],
): boolean {
  return left.length === right.length && left.every((item, index) => {
    const other = right[index];
    return item.chatId === other?.chatId
      && item.workspaceId === other.workspaceId
      && item.title === other.title;
  });
}
