/**
 * TabManager — manages multi-chat tab state.
 *
 * Tracks which chats are open, their display titles, and provides
 * tab close logic (returning the next active chat ID).
 */
export type OpenChat = {
  chatId: string;
  title: string;
  tabId?: string;
  workspaceId?: string;
  workspaceLabel?: string;
  workspaceKind?: 'local' | 'ssh';
};

export class TabManager {
  private openTabIds: string[] = [];
  private chatSummaryCache = new Map<string, OpenChat>();

  addTab(
    chatId: string,
    title: string,
    meta?: Omit<OpenChat, 'chatId' | 'title'>,
  ): void {
    const tabId = meta?.tabId ?? (meta?.workspaceId ? `${meta.workspaceId}::${chatId}` : chatId);
    this.chatSummaryCache.set(tabId, {
      chatId,
      title: title || chatId,
      ...meta,
      tabId,
    });
    if (!this.openTabIds.includes(tabId)) {
      this.openTabIds.push(tabId);
    }
    // Evict cache entries not referenced by any open tab
    for (const key of this.chatSummaryCache.keys()) {
      if (!this.openTabIds.includes(key)) {
        this.chatSummaryCache.delete(key);
      }
    }
  }

  closeTab(idOrChatId: string): string | null {
    const tabId = this.resolveTabId(idOrChatId);
    if (!tabId) {
      return null;
    }
    this.openTabIds = this.openTabIds.filter((id) => id !== tabId);
    this.chatSummaryCache.delete(tabId);
    const nextTab = this.chatSummaryCache.get(this.openTabIds[this.openTabIds.length - 1] ?? '');
    return nextTab?.chatId ?? null;
  }

  getOpenChats(): OpenChat[] {
    return this.openTabIds
      .map((id) => this.chatSummaryCache.get(id))
      .filter((entry): entry is OpenChat => entry != null);
  }

  getOpenChatIds(): string[] {
    return this.getOpenChats().map((entry) => entry.chatId);
  }

  clear(): void {
    this.openTabIds = [];
    this.chatSummaryCache.clear();
  }

  includes(idOrChatId: string): boolean {
    return this.resolveTabId(idOrChatId) != null;
  }

  private resolveTabId(idOrChatId: string): string | null {
    if (this.chatSummaryCache.has(idOrChatId)) {
      return idOrChatId;
    }
    for (const [tabId, summary] of this.chatSummaryCache) {
      if (summary.chatId === idOrChatId) {
        return tabId;
      }
    }
    return null;
  }
}
