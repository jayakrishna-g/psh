import { ipcMain, type BrowserWindow } from 'electron';
import { IPC } from '../../shared/channels.js';
import type { TrayChatActivityItem } from '../../shared/runtime-host-types.js';

export function registerTrayIpc(
  setUnreadChats: (chats: TrayChatActivityItem[]) => void,
  owners: {
    getUserId: () => string | null;
    getMainWindow: () => BrowserWindow | null;
    getPetWindow: () => BrowserWindow | null;
    onUserChanged: (listener: () => void) => () => void;
  },
): void {
  let ownerId: string | null = null;
  let revision = -1;
  owners.onUserChanged(() => { ownerId = null; revision = -1; });
  ipcMain.on(IPC.trayUnreadChatsUpdate, (event, payload: { chats?: unknown; userId?: unknown; revision?: unknown }) => {
    const currentUserId = owners.getUserId();
    if (!currentUserId || payload?.userId !== currentUserId
      || event.sender.isDestroyed() || !event.senderFrame || event.senderFrame !== event.sender.mainFrame
      || (event.sender !== owners.getMainWindow()?.webContents && event.sender !== owners.getPetWindow()?.webContents)
      || !Number.isSafeInteger(payload?.revision) || (payload.revision as number) < 0
      || !Array.isArray(payload?.chats) || payload.chats.length > 500) return;
    const chats: TrayChatActivityItem[] = [];
    for (const value of payload.chats) {
      if (!value || typeof value !== 'object') return;
      const candidate = value as Partial<TrayChatActivityItem>;
      if (typeof candidate.chatId !== 'string' || candidate.chatId.trim().length === 0) return;
      if (candidate.workspaceId != null && typeof candidate.workspaceId !== 'string') return;
      if (candidate.title != null && typeof candidate.title !== 'string') return;
      chats.push({
        chatId: candidate.chatId.slice(0, 512),
        workspaceId: candidate.workspaceId?.slice(0, 512) ?? null,
        title: candidate.title?.slice(0, 2_000) ?? null,
      });
    }
    if (ownerId !== currentUserId) { ownerId = currentUserId; revision = -1; }
    if ((payload.revision as number) <= revision) return;
    revision = payload.revision as number;
    setUnreadChats(chats);
  });
}
