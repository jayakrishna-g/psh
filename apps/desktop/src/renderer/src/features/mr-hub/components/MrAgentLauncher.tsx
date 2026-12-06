import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  AlertCircle,
  FileSearch,
  Loader2,
  MessageSquare,
  MessageSquareReply,
  Plus,
} from 'lucide-react';
import { Button } from '@/ui/button';
import { Alert, AlertDescription } from '@/ui/alert';
import { Badge } from '@/ui/badge';
import { Separator } from '@/ui/separator';
import { createChat, listWorkspaces } from 'cairnly-runtime-bindings/api';
import type {
  ChatRecord,
  ComposerPreferences,
} from 'cairnly-runtime-bindings/types';
import { getElectronAPI } from '@/lib/rpc';
import {
  resolveDefaultLlmId,
  useStoreLlms,
} from '@/features/chat/hooks/use-llm-registry';
import { useActiveSpace } from '@/providers/space-provider';
import { queryKeys } from '@/lib/query-keys';
import { getSpaceIntegrationRevision } from '@/lib/space-integration-cache';
import { useSpaceIntegrationRevision } from '@/lib/use-space-integration-revision';
import type { MergeRequestSummary } from '../types';
import type { MrChatAction } from '../lib/mr-chat-context';
import { mrContextFromMr } from '../lib/mr-chat-context';
import {
  findMrWorkspace,
  mrChatKey,
  resolveExistingMrChat,
} from '../lib/mr-chat-lookup';
import { desktopStreamManager } from '@/lib/desktop-stream-manager';
import { subscribeMrLauncherAction } from '../lib/mr-launcher-events';
import type { MrPerspective } from '../lib/mr-perspective';
import { useMrActionOwner } from '../hooks/use-mr-action-owner';
import { useMrSpaceQuery } from '../hooks/use-mr-space-query';
import { useSpaceNavigation } from '@/features/spaces/SpaceNavigationProvider';
import { useMrReviewDiscussions } from '../hooks/use-mr-review-discussions';
import { MrLauncherActions } from './MrChatStarter';
import { settle } from '@/lib/settle';

const HARNESS_MODE = 'edit';
/** Prevent the launcher from wedging forever on a hung IPC/runtime call. */
const OPEN_CHAT_TIMEOUT_MS = 45_000;

async function withTimeout<T>(
  promise: Promise<T>,
  label: string,
  ms = OPEN_CHAT_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `${label} timed out after ${Math.round(ms / 1000)}s — check this Space's connection, then retry.`,
            ),
          );
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Empty chat record so the route can mount without waiting on fetchChat. */
function emptyChatRecord(
  chat: {
    chat_id: string;
    title?: string | null;
    status: string;
    is_pinned: boolean;
    metadata: Record<string, unknown>;
    extra: Record<string, unknown>;
    composer_preferences: ComposerPreferences;
    model: string | null;
    tool_count: number;
    local_tools: ChatRecord['local_tools'];
    warnings: string[];
    workspace_id?: string | null;
    workspace_root?: string | null;
    client_context?: ChatRecord['client_context'];
    cumulative_usage?: ChatRecord['cumulative_usage'];
    context_tokens_estimate?: number | null;
  },
  workspaceId: string,
): ChatRecord {
  return {
    ...chat,
    workspace_id: chat.workspace_id ?? workspaceId,
    messages: [],
    pending_deferred: null,
    background_tasks: null,
  };
}

interface MrAgentLauncherProps {
  mr: MergeRequestSummary;
  perspective: MrPerspective;
  /** Checkout card rendered at the top of the right rail. */
  checkoutSection?: ReactNode;
  /**
   * Rest of the right rail (GitLab actions, review comments). Rendered below
   * the combined agent + checkout card and above the session controls.
   */
  children?: ReactNode;
  checkoutPath?: string | null;
  /**
   * SSH host the checkout lives on, or null/undefined for this machine. When
   * set, the chat is rooted on that host's runtime so the agent edits and runs
   * commands where the code actually is.
   */
  checkoutHost?: { id: string; label: string } | null;
}

export function MrAgentLauncher({
  mr,
  perspective,
  checkoutSection,
  children,
  checkoutPath,
  checkoutHost,
}: MrAgentLauncherProps) {
  const navigate = useNavigate();
  const { activeSpace, runtimeUrl } = useActiveSpace();
  const { mrChatSession, captureSelection } = useSpaceNavigation();
  const queryClient = useQueryClient();
  const gitlabRevision = useSpaceIntegrationRevision('gitlab') ?? 0;
  const { verifiedLlms: llms } = useStoreLlms(runtimeUrl);
  const { query: reviewDiscussionsQuery, threads: reviewThreads } =
    useMrReviewDiscussions(mr);
  const defaultLlmId = useMemo(() => resolveDefaultLlmId(llms), [llms]);
  const unresolvedThreads = useMemo(
    () => reviewThreads.filter((thread) => !thread.resolved),
    [reviewThreads],
  );
  const unresolvedFileCount = useMemo(
    () =>
      new Set(
        unresolvedThreads
          .map(
            (thread) =>
              thread.position?.newPath ?? thread.position?.oldPath ?? null,
          )
          .filter((path): path is string => Boolean(path)),
      ).size,
    [unresolvedThreads],
  );

  const hostId = activeSpace.hostId;
  const key = mrChatKey(mr, hostId);
  const { capture, enabled } = useMrActionOwner(['agent', key, checkoutPath]);
  const attempt = useRef(0);
  const workspaceQuery = useMrSpaceQuery({
    resource: ['checkout-workspace', checkoutPath],
    queryKey: ['mr-hub', 'checkout-workspace', runtimeUrl, checkoutPath],
    queryFn: async () => {
      const workspaces = await listWorkspaces(runtimeUrl!);
      return findMrWorkspace(workspaces, checkoutPath)?.workspace_id ?? null;
    },
    enabled: Boolean(checkoutPath),
    staleTime: 30_000,
  });
  const existingQuery = useMrSpaceQuery({
    resource: ['existing-chat', key, checkoutPath, workspaceQuery.data],
    queryKey: ['mr-hub', 'existing-chat', runtimeUrl, key, checkoutPath, workspaceQuery.data],
    queryFn: () => resolveExistingMrChat(runtimeUrl!, mr, workspaceQuery.data!, checkoutPath!, hostId),
    enabled: !workspaceQuery.readOnly && Boolean(workspaceQuery.data && checkoutPath),
    staleTime: 30_000,
  });
  const lookupReady = !workspaceQuery.readOnly && (!workspaceQuery.data || !existingQuery.readOnly);
  const existing = lookupReady && !existingQuery.readOnly ? existingQuery.data : null;
  const lookupError = workspaceQuery.isError ? workspaceQuery.error
    : workspaceQuery.data && existingQuery.isError ? existingQuery.error : null;

  const open = useMutation({
    mutationFn: async (opts?: { pendingAction?: MrChatAction; forceNew?: boolean }) => {
      const lease = capture();
      const credentialIsCurrent = () => getSpaceIntegrationRevision(queryClient, {
        accountId: lease.owner.accountId, spaceId: activeSpace.id, service: 'gitlab',
      }) === gitlabRevision;
      if (!credentialIsCurrent()) return null;
      const selectionIsCurrent = captureSelection();
      const queue = (record: { workspaceId: string; chatId: string }) => mrChatSession.getState().enqueue(
        { ...record, spaceId: activeSpace.id }, lease.owner,
        mrContextFromMr(mr, checkoutPath, null, checkoutHost ?? null),
        gitlabRevision,
        opts?.pendingAction ? { action: opts.pendingAction, isCurrent: selectionIsCurrent } : undefined,
      );
      const sequence = ++attempt.current;
      const isCurrent = () => sequence === attempt.current && lease.isCurrent() && credentialIsCurrent();
      const opened = await settle(async () => {
        if (!checkoutPath || !lookupReady || (checkoutHost?.id ?? null) !== hostId) {
          throw new Error('Wait for checkout and chat discovery in this Space.');
        }
        const workspaceId = workspaceQuery.data;
        const attached = workspaceId && activeSpace.workspaceIds.includes(workspaceId)
          ? { workspaceId, runtimeUrl: lease.owner.runtimeUrl }
          : await withTimeout(getElectronAPI().mrCheckoutAttach({
            owner: lease.owner, hostId: hostId ?? undefined,
            workspaceRoot: checkoutPath, label: `MR !${mr.iid}`,
          }), 'Opening checkout project');
        if (!isCurrent()) return null;
        if (attached.runtimeUrl !== lease.owner.runtimeUrl) throw new Error('The checkout runtime changed. Refresh this Space and try again.');

        if (!opts?.forceNew) {
          const record = existing?.workspaceId === attached.workspaceId ? existing
            : await resolveExistingMrChat(lease.owner.runtimeUrl, mr, attached.workspaceId, checkoutPath, hostId);
          if (!isCurrent()) return null;
          if (record) {
            queue(record);
            return { record, isCurrent };
          }
        }
        if (!defaultLlmId) throw new Error('No model available — choose one in this Space first.');
        const prefs: ComposerPreferences = {
          mode: HARNESS_MODE, llm_id: defaultLlmId, extra_tool_server_ids: [],
          disabled_mcp_server_ids: [],
          enabled_runtime_default_mcp_server_ids: ['mr_hub_mcp'],
        };
        // Integration credentials already belong to this Space's Runtime.
        // Never activate a different runtime or copy another machine's tokens.
        const chat = await withTimeout(createChat(lease.owner.runtimeUrl, attached.workspaceId, {
          title: `MR !${mr.iid}: ${mr.title}`, composerPreferences: prefs,
          clientContext: { host_client: 'desktop', client_name: 'Cairnly Desktop', platform: navigator.platform, shell: null },
        }), 'Creating MR chat', 30_000);
        if (!isCurrent()) return null;
        const record = { workspaceId: attached.workspaceId, chatId: chat.chat_id, checkoutPath, hostId };
        desktopStreamManager.hydrateFromRecord(
          { workspaceId: record.workspaceId, runtimeUrl: lease.owner.runtimeUrl, chatId: record.chatId },
          emptyChatRecord(chat, record.workspaceId),
        );
        queue(record);
        void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChatsAll() });
        void queryClient.invalidateQueries({ queryKey: ['mr-hub', 'checkout-workspace', runtimeUrl, checkoutPath] });
        void queryClient.invalidateQueries({ queryKey: ['mr-hub', 'existing-chat', runtimeUrl, key, checkoutPath] });
        return { record, isCurrent };
      });
      if (opened.ok) return opened.value;
      if (!isCurrent()) return null;
      throw opened.error;
    },
    onSuccess: (completed) => {
      if (!completed?.isCurrent()) return;
      navigate({
        to: '/workspace/$workspaceId/chat/$chatId',
        params: { workspaceId: completed.record.workspaceId, chatId: completed.record.chatId },
      });
    },
  });
  const cancelOpen = () => { attempt.current++; open.reset(); };
  const continueChat = (pendingAction?: MrChatAction) => open.mutate({ pendingAction });
  const startFreshChat = (pendingAction?: MrChatAction) => open.mutate({ pendingAction, forceNew: true });
  const handleOpen = (pendingAction?: MrChatAction) => {
    if (enabled && lookupReady && checkoutPath && !open.isPending) open.mutate({ pendingAction });
  };
  const handleOpenRef = useRef(handleOpen);
  useLayoutEffect(() => {
    handleOpenRef.current = handleOpen;
  });
  useEffect(() => subscribeMrLauncherAction(action => handleOpenRef.current(action)), []);

  const actionsDisabled = open.isPending || !enabled || !lookupReady || (!defaultLlmId && !existing) || !checkoutPath;
  const primaryAction =
    perspective === 'reviewer'
      ? ('review' as const)
      : ('address-review' as const);
  const primaryLabel =
    perspective === 'reviewer' ? 'Review & comment' : 'Fix unresolved with Cairnly';
  const suggestedActionIds =
    perspective === 'reviewer'
      ? (['summarize', 'risk-check', 'fix'] as const)
      : (['pipeline', 'rebase', 'fix'] as const);

  return (
    <div className="flex h-full min-h-0 flex-col bg-muted/10">
      <section className="shrink-0 px-4 py-4" aria-label="MR workflow">
        <div className="flex items-start gap-3">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
            {perspective === 'reviewer' ? (
              <FileSearch className="size-4" />
            ) : (
              <MessageSquareReply className="size-4" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <p className="truncate text-sm font-semibold">
                {perspective === 'reviewer'
                  ? 'Review this MR'
                  : 'Resolve feedback'}
              </p>
              <Badge variant="secondary" className="shrink-0">
                {unresolvedThreads.length}
              </Badge>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {reviewDiscussionsQuery.isPending
                ? 'Loading review threads…'
                : perspective === 'creator' && unresolvedFileCount > 0
                  ? `${unresolvedThreads.length} unresolved across ${unresolvedFileCount} ${unresolvedFileCount === 1 ? 'file' : 'files'}`
                  : `${unresolvedThreads.length} unresolved ${unresolvedThreads.length === 1 ? 'thread' : 'threads'}`}
            </p>
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          className="mt-3 w-full"
          disabled={actionsDisabled}
          onClick={() => handleOpen(primaryAction)}
        >
          {perspective === 'reviewer' ? (
            <FileSearch data-icon="inline-start" />
          ) : (
            <MessageSquareReply data-icon="inline-start" />
          )}
          {primaryLabel}
        </Button>
      </section>

      <Separator />

      {checkoutSection}

      <div className="flex shrink-0 flex-col gap-3 px-4 py-3.5">
        <div className="flex flex-col gap-0.5">
          <p className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
            Suggested actions
          </p>
          <p className="text-xs text-muted-foreground">
            {checkoutPath
              ? perspective === 'reviewer'
                ? 'Run a focused check without leaving the review.'
                : 'Move this MR toward merge-ready.'
              : 'Checkout this MR to enable these actions.'}
          </p>
        </div>
        <MrLauncherActions
          disabled={actionsDisabled}
          onOpenChat={() => handleOpen()}
          onAction={(action) => handleOpen(action)}
          actionIds={suggestedActionIds}
        />
        {checkoutPath && !defaultLlmId ? (
          <p className="text-xs text-muted-foreground">
            Choose a default model in this Space to enable these actions.
          </p>
        ) : null}
      </div>

      <Separator />

      {lookupError ? (
        <div className="px-4 pb-3">
          <Alert variant="destructive"><AlertCircle /><AlertDescription>
            Could not look up this Space's MR chat. Retry to verify existing sessions.
            <Button variant="outline" size="sm" className="mt-2" disabled={workspaceQuery.isFetching || existingQuery.isFetching}
              onClick={() => void (workspaceQuery.isError ? workspaceQuery.refetch() : existingQuery.refetch())}>Retry chat lookup</Button>
          </AlertDescription></Alert>
        </div>
      ) : null}

      {open.isError ? (
        <div className="shrink-0 px-4 pb-3">
          <Alert variant="destructive">
            <AlertCircle />
            <AlertDescription>
              {open.error instanceof Error
                ? open.error.message
                : String(open.error)}
            </AlertDescription>
          </Alert>
        </div>
      ) : null}

      {/* GitLab actions + review comments. `min-h-0` lets the comments list
          claim the leftover height instead of the rail ending mid-column. */}
      <div className="flex min-h-0 flex-1 flex-col">{children}</div>

      {/* Session controls stay pinned at the bottom of the rail. */}
      {existing || open.isPending ? (
        <>
          <Separator />
          <div className="shrink-0 bg-background px-4 py-2.5">
            {open.isPending ? (
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 data-icon="inline-start" className="animate-spin" />{' '}
                  Opening chat…
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={cancelOpen}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 justify-center gap-1.5 text-xs"
                  onClick={() => continueChat()}
                  disabled={actionsDisabled}
                >
                  <MessageSquare data-icon="inline-start" />
                  Continue chat
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-8 justify-center gap-1.5 text-xs"
                  onClick={() => startFreshChat()}
                  disabled={actionsDisabled || !defaultLlmId}
                >
                  <Plus data-icon="inline-start" />
                  Start fresh
                </Button>
              </div>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
