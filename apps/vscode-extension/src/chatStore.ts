type MementoLike = {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): Thenable<void>;
};

const CHAT_KEY = 'cairnly.workspaceChats';
const OPEN_TABS_KEY = 'cairnly.openTabs';

export class WorkspaceChatStore {
  constructor(private readonly workspaceState: MementoLike) {}

  private readAll(): Record<string, string> {
    return this.workspaceState.get<Record<string, string>>(CHAT_KEY, {});
  }

  getChatId(workspaceKey: string): string | null {
    return this.readAll()[workspaceKey] ?? null;
  }

  async setChatId(workspaceKey: string, chatId: string): Promise<void> {
    const chats = this.readAll();
    chats[workspaceKey] = chatId;
    await this.workspaceState.update(CHAT_KEY, chats);
  }

  async clearChatId(workspaceKey: string): Promise<void> {
    const chats = this.readAll();
    if (!(workspaceKey in chats)) return;
    delete chats[workspaceKey];
    await this.workspaceState.update(CHAT_KEY, chats);
  }

  getOpenChatIds(workspaceKey: string): string[] {
    const all = this.workspaceState.get<Record<string, string[]>>(OPEN_TABS_KEY, {});
    return all[workspaceKey] ?? [];
  }

  async setOpenChatIds(workspaceKey: string, ids: string[]): Promise<void> {
    const all = this.workspaceState.get<Record<string, string[]>>(OPEN_TABS_KEY, {});
    all[workspaceKey] = ids;
    await this.workspaceState.update(OPEN_TABS_KEY, all);
  }
}
