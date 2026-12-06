/** Manager IDs are reserved by Runtime and always use its dedicated page. */
export function isManagerChat(chatId: string): boolean {
  return chatId.startsWith('manager_');
}

export function chatRoute(workspaceId: string, chatId: string): string {
  return isManagerChat(chatId) ? '/manager'
    : `/workspace/${encodeURIComponent(workspaceId)}/chat/${encodeURIComponent(chatId)}`;
}

export type ChatLinkTarget = { workspaceId: string; chatId: string };
export type OpenChatDeepLinkRequest = { url: string; sourceWorkspaceId?: string; sourceChatId?: string };
export type OpenChatDeepLinkResult = ChatLinkTarget & { registered: boolean };
export type ChatNavigationReference = {
  chat_id: string; workspace_id: string; chat_url: string; title: string | null; status: string;
  workspace_root: string; workspace_key: string | null; workspace_name: string;
  workspace_archived: boolean; archive_updated_at: string | null; is_manager: boolean;
  created_at: string; updated_at: string;
  appearance?: import('./workspace-appearance.js').WorkspaceAppearance | null;
  worktree?: import('cairnly-runtime-bindings/git').LegacyWorktreeDescriptor | null;
};

const CHAT_LINK_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Stable identifiers only: a chat link never contains a Runtime URL or project path. */
export function buildChatDeepLink(workspaceId: string, chatId: string): string {
  if (!CHAT_LINK_ID.test(workspaceId) || !CHAT_LINK_ID.test(chatId)) throw new Error('Invalid chat identity.');
  return `cairnly://workspace/${workspaceId}/chat/${chatId}`;
}

export function parseChatDeepLink(href: string): ChatLinkTarget | null {
  const match = /^cairnly:\/\/workspace\/([A-Za-z0-9_-]{1,128})\/chat\/([A-Za-z0-9_-]{1,128})$/.exec(href);
  return match ? { workspaceId: match[1]!, chatId: match[2]! } : null;
}

/** Preserve the previous Coordinator format without treating arbitrary file paths as chats. */
export function parseChatRoute(href: string): ChatLinkTarget | null {
  const match = /^\/workspace\/(ws_[A-Za-z0-9_-]+)\/chat\/((?:chat|manager)_[A-Za-z0-9_-]+)$/.exec(href);
  return match && CHAT_LINK_ID.test(match[1]!) && CHAT_LINK_ID.test(match[2]!)
    ? { workspaceId: match[1]!, chatId: match[2]! } : null;
}

/** Canonicalize recognized chat destinations before the browser resolves a relative href. */
export function canonicalChatHref(href: string): string | null {
  const target = parseChatDeepLink(href) ?? parseChatRoute(href);
  return target ? buildChatDeepLink(target.workspaceId, target.chatId) : null;
}
