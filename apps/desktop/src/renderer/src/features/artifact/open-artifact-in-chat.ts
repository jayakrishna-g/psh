/**
 * Chats about an artifact, from the Artifacts pages.
 *
 * `openArtifactInChat` opens a chat with its Artifacts tab showing one
 * artifact, where no chat pane exists yet.
 *
 * Navigating to the chat route makes the dock open (or focus) the chat's pane;
 * the pane's mini dock mounts a frame or two later. Until both exist there is
 * nothing to show the artifact in, so this waits for them (briefly) and then
 * opens the Artifacts tab on it.
 */

import { openArtifactInPane } from '@/chat-dock/dock-actions';
import { getPaneIdForChat } from '@/chat-dock/conversation-pane-state-store';
import { artifactIntentParam, type ArtifactIntent } from './artifact-intent';

const GIVE_UP_AFTER_MS = 4_000;

type Navigate = (options: {
  to: '/workspace/$workspaceId/chat/$chatId';
  params: { workspaceId: string; chatId: string };
}) => unknown;

export function openArtifactInChat(
  navigate: Navigate,
  target: { workspaceId: string; chatId: string; artifactId?: string | null },
): void {
  const { workspaceId, chatId, artifactId } = target;
  void navigate({ to: '/workspace/$workspaceId/chat/$chatId', params: { workspaceId, chatId } });
  if (!artifactId) return;
  const started = performance.now();
  const attempt = () => {
    const paneId = getPaneIdForChat(workspaceId, chatId);
    if (paneId && openArtifactInPane(paneId, artifactId)) return;
    if (performance.now() - started < GIVE_UP_AFTER_MS) requestAnimationFrame(attempt);
  };
  requestAnimationFrame(attempt);
}

/**
 * Start a chat about an artifact on the New Chat page: make one of a kind,
 * fork one, or change one in place. The page shows what the chat is for by
 * the composer, starts out of any project, and words the first message when
 * the user sends (`artifact-intent.ts`); `prompt` fills the composer first.
 */
export function startArtifactChat(
  navigate: (options: { to: '/workspace'; search: { artifact: string; prompt?: string } }) => unknown,
  intent: ArtifactIntent,
  prompt?: string,
): void {
  void navigate({ to: '/workspace', search: { artifact: artifactIntentParam(intent), ...(prompt ? { prompt } : {}) } });
}
