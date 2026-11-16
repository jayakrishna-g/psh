import { chatRoute, type ChatLinkTarget } from '@shared/chat-route';

export type NavigateListener = (to: string, reason?: string) => void;

// Shared by main-process navigation messages and verified chat links.
const listeners = new Set<NavigateListener>();

export function subscribeHostNavigation(listener: NavigateListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function dispatchHostNavigation(to: string, reason?: string): void {
  listeners.forEach(listener => listener(to, reason));
}

/** A verified user-clicked chat reference follows the same routing path as notifications. */
export function requestChatNavigation(target: ChatLinkTarget): void {
  dispatchHostNavigation(chatRoute(target.workspaceId, target.chatId), 'chat_link');
}
