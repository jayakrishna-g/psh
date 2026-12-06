import { showPaneTool } from '@/chat-dock/dock-actions';
import type { ComposerPreferences } from 'cairnly-runtime-bindings/types';
import {
  desktopStreamManager,
  type DesktopChatTarget,
} from '@/lib/desktop-stream-manager';
import type { QueryClient } from '@tanstack/react-query';
import type { SpaceRuntimeOwner } from '@shared/space-types';
import type { MergeRequestChanges } from '../types';
import { spaceQueryIdentity } from '@/lib/space-query-cache';
import { getPipelineDigest } from './pipeline-context';
import type { createMrChatSession, MrChatSessionEntry } from './mr-chat-session';
import {
  buildMrActionPrompt,
  MR_CHAT_ACTIONS,
  MR_SUMMARY_ACTIONS,
  MR_SUMMARY_FOLLOWUP_ACTIONS,
} from './mr-agent-prompts';
import {
  type MrChatAction,
  type MrChatContext,
} from './mr-chat-context';
import { formatFolderRollup } from './mr-folder-rollup';

export type RunMrChatActionOptions = {
  paneId?: string;
  /** True when resuming an MR chat that already has messages. */
  continuing?: boolean;
};

export type MrChatActionLease = {
  target: DesktopChatTarget;
  owner: SpaceRuntimeOwner & { spaceId: string };
  session: ReturnType<typeof createMrChatSession>;
  key: string;
  entry: MrChatSessionEntry;
  queryClient: QueryClient;
  isCurrent: () => boolean;
};

function folderRollup(lease: MrChatActionLease, ctx: MrChatContext) {
  const { owner, queryClient } = lease;
  const { queryKey } = spaceQueryIdentity({
    scope: { accountId: owner.accountId, spaceId: owner.spaceId, resource: ['mr-hub', 'changes', ctx.projectId, ctx.iid] },
    queryKey: ['mr-hub', 'changes', ctx.projectId, ctx.iid, owner.runtimeUrl], generation: owner.generation,
  });
  const state = queryClient.getQueryState<MergeRequestChanges>(queryKey);
  if (!state || state.status !== 'success' || state.fetchStatus !== 'idle' || state.isInvalidated
    || state.dataUpdatedAt < Date.now() - 60_000 || !state.data
    || (ctx.headSha && (state.data.diff_refs?.head_sha ?? state.data.sha) !== ctx.headSha)) return null;
  return formatFolderRollup(state.data.changes ?? []);
}

/**
 * Run an MR Hub quick action by sending its prompt into the chat's stream.
 *
 * The visible chat must capture a current account/Space/connection lease.
 * Consuming its exact handoff is atomic so retained panes and StrictMode cannot
 * double-send a queued action. No asynchronous context write can re-queue it.
 */
export async function runMrChatAction(
  lease: MrChatActionLease,
  action: MrChatAction,
  composerPreferences: ComposerPreferences,
  options: RunMrChatActionOptions = {},
): Promise<void> {
  if (!lease.isCurrent() || !lease.session.getState().consume(lease.key, lease.entry)) return;
  const ctx: MrChatContext = {
    ...lease.entry.context,
    pipelineFailures: getPipelineDigest(lease.queryClient, lease.owner, {
      project_id: lease.entry.context.projectId, iid: lease.entry.context.iid, sha: lease.entry.context.headSha,
    }),
    folderRollup: MR_SUMMARY_ACTIONS.has(action) ? folderRollup(lease, lease.entry.context) : null,
  };

  const meta =
    MR_CHAT_ACTIONS.find((item) => item.id === action) ??
    MR_SUMMARY_FOLLOWUP_ACTIONS.find((item) => item.id === action);
  if (meta?.openGit && options.paneId) showPaneTool(options.paneId, 'git');
  if (meta?.openTerminal && options.paneId) showPaneTool(options.paneId, 'terminal');

  if (action === 'custom') return;

  await desktopStreamManager.send(
    lease.target,
    buildMrActionPrompt(action, ctx, { continuing: options.continuing ?? false }),
    composerPreferences,
  );
}
