import { useEffect } from 'react';
import type { ComposerPreferences } from 'cairnly-runtime-bindings/types';
import { useMrChatContext } from '../hooks/use-mr-chat-context';
import { pendingMrAction } from '../lib/mr-chat-session';
import { runMrChatAction } from '../lib/mr-chat-dispatcher';

interface MrChatPendingActionRunnerProps {
  chatId: string;
  workspaceId: string;
  /** Null when the workspace's runtime is unavailable (e.g. SSH disconnected). */
  runtimeUrl: string | null;
  paneId?: string;
  composerPreferences: ComposerPreferences;
}

/** Runs a Space-owned quick action once, for new chats and warm returns alike. */
export function MrChatPendingActionRunner({
  chatId,
  workspaceId,
  runtimeUrl,
  paneId,
  composerPreferences,
}: MrChatPendingActionRunnerProps) {
  const context = useMrChatContext(workspaceId, chatId, runtimeUrl);
  useEffect(() => {
    const lease = context.capture();
    if (!lease) return;
    const action = pendingMrAction(lease.entry, lease.owner);
    if (action) void runMrChatAction(lease, action, composerPreferences, { paneId, continuing: true });
  }, [context, composerPreferences, paneId]);

  return null;
}
