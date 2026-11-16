import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMrSpaceQuery } from '../hooks/use-mr-space-query';
import { useMrActionOwner } from '../hooks/use-mr-action-owner';
import {
  Activity,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Clock,
  GitMerge,
  Loader2,
  MessageSquarePlus,
  PlayCircle,
  Send,
  ThumbsDown,
  ThumbsUp,
} from 'lucide-react';
import { SiGitlab } from 'react-icons/si';
import { Button } from '@/ui/button';
import { Alert, AlertDescription } from '@/ui/alert';
import { Badge } from '@/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/ui/card';
import { ScrollArea } from '@/ui/scroll-area';
import { Textarea } from '@/ui/textarea';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { notify } from '@/features/notifications/notification-toast';
import { useActiveSpaceRuntimeUrl } from '@/providers/space-provider';
import {
  approveMr,
  mergeMr,
  fetchGitlabStatus,
  fetchMrApprovals,
  fetchMrDiscussions,
  postMrComment,
  unapproveMr,
} from '../api';
import type { MergeRequestSummary } from '../types';
import { mrReviewDiscussionsQueryKey } from '../hooks/use-mr-review-discussions';

interface MrActionsBarProps {
  mr: MergeRequestSummary;
  onOpenBuild: () => void;
}

interface BotReply {
  kind: 'ci' | 'mergecheck';
  postedAt: string;
  status: 'waiting' | 'responded' | 'timeout' | 'cancelled';
  body?: string;
  authorUsername?: string;
}

type Status =
  | { kind: 'idle' }
  | { kind: 'ok'; label: string }
  | { kind: 'err'; message: string };

interface RawNote {
  id: number;
  body: string;
  author?: { username?: string };
  created_at: string;
  system?: boolean;
}

/** Bot ack messages we should keep polling past. */
function isInterimBotMessage(body: string, kind: BotReply['kind']): boolean {
  const b = body.toLowerCase().trim();
  if (!b) return true;

  // Verdict-shaped replies are never interim, even if they mention "wait".
  if (kind === 'mergecheck') {
    if (
      b.includes('does not meet') ||
      b.includes('meet automerge criteria') ||
      b.includes('automerge criteria') ||
      b.includes('approved for merge') ||
      b.includes('can be merged')
    ) {
      return false;
    }
  }
  if (kind === 'ci') {
    if (
      b.includes('failed') ||
      b.includes('passed') ||
      b.includes('success') ||
      b.includes('ci result')
    ) {
      return false;
    }
  }

  if (b.includes('please wait')) return true;
  if (b.includes('starting mergecheck')) return true;
  if (b.includes('[mergecheck]: starting')) return true;
  if (b.includes('triggered') && b.includes('wait')) return true;
  if (/^starting\b/.test(b)) return true;
  return false;
}

/** Allow small clock skew between client post time and GitLab note timestamps. */
const TRIGGER_SKEW_MS = 60_000;

function noteIsAfterTrigger(note: RawNote, triggerIso: string): boolean {
  const triggerMs = new Date(triggerIso).getTime() - TRIGGER_SKEW_MS;
  const noteMs = new Date(note.created_at).getTime();
  if (Number.isNaN(noteMs)) return true;
  return noteMs >= triggerMs;
}

const matchers: Record<
  BotReply['kind'],
  (n: RawNote, since: string) => boolean
> = {
  ci: (n, since) => {
    if (!noteIsAfterTrigger(n, since)) return false;
    const b = (n.body || '').toLowerCase();
    return (
      b.includes('[ci]') ||
      b.includes('[gitlab-ci]') ||
      b.includes('pipeline') ||
      b.includes('comment ci') ||
      b.includes('ci result')
    );
  },
  mergecheck: (n, since) => {
    if (!noteIsAfterTrigger(n, since)) return false;
    const b = (n.body || '').toLowerCase();
    return (
      b.includes('mergecheck') ||
      b.includes('automerge') ||
      b.includes('does not meet') ||
      b.includes('meet criteria')
    );
  },
};

function isFinalBotReply(
  note: RawNote,
  since: string,
  kind: BotReply['kind'],
): boolean {
  if (!matchers[kind](note, since)) return false;
  return !isInterimBotMessage(note.body || '', kind);
}

async function waitForBotReply(
  runtimeUrl: string,
  mr: MergeRequestSummary,
  triggerIso: string,
  kind: BotReply['kind'],
  opts: { intervalMs: number; timeoutMs: number; isCancelled?: () => boolean },
): Promise<RawNote | null> {
  const deadline = Date.now() + opts.timeoutMs;
  while (Date.now() < deadline) {
    if (opts.isCancelled?.()) return null;
    try {
      const data = await fetchMrDiscussions(runtimeUrl, mr.project_id, mr.iid);
      if (opts.isCancelled?.()) return null;
      const items = (data.items ?? []) as Array<{ notes?: RawNote[] }>;
      const notes: RawNote[] = [];
      for (const d of items) {
        for (const n of d.notes ?? []) notes.push(n);
      }
      notes.sort((a, b) => a.created_at.localeCompare(b.created_at));
      const finals = notes.filter((n) => isFinalBotReply(n, triggerIso, kind));
      if (finals.length > 0) return finals[finals.length - 1];
    } catch {
      // swallow and keep polling until deadline
    }
    await new Promise((r) => setTimeout(r, opts.intervalMs));
  }
  return null;
}

export function MrActionsBar({ mr, onOpenBuild }: MrActionsBarProps) {
  const runtimeUrl = useActiveSpaceRuntimeUrl() || '';
  const queryClient = useQueryClient();
  // Feedback may survive a head update, but never a different review/account,
  // Space endpoint or GitLab identity. Write authority still includes the SHA.
  const reviewContext = useMrActionOwner(['gitlab-actions', mr.web_url, mr.project_id, mr.iid]);
  const actions = useMrActionOwner(['gitlab-actions', mr.web_url, mr.project_id, mr.iid, mr.sha]);
  const { confirm, confirmDialog } = useConfirmDialog();
  const mrKey = `${mr.project_id}!${mr.iid}`;
  /** Bumped on MR switch — in-flight bot polls check this before updating state. */
  const pollGenerationRef = useRef(0);

  const [composerOpen, setComposerOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const [replies, setReplies] = useState<BotReply[]>([]);
  const [showReplies, setShowReplies] = useState(true);
  const [approvalError, setApprovalError] = useState<string | null>(null);

  const gitlabUserQuery = useMrSpaceQuery({
    resource: ['gitlab-status'],
    queryKey: ['mr-hub', 'gitlab-status', runtimeUrl],
    queryFn: () => fetchGitlabStatus(runtimeUrl),
    enabled: !!runtimeUrl,
    staleTime: 120_000,
  });

  const approvalsQuery = useMrSpaceQuery({
    resource: ['approvals', mr.project_id, mr.iid],
    queryKey: ['mr-hub', 'approvals', runtimeUrl, mr.project_id, mr.iid],
    queryFn: () => fetchMrApprovals(runtimeUrl, mr.project_id, mr.iid),
    enabled: !!runtimeUrl,
    staleTime: 30_000,
  });

  const currentUsername = gitlabUserQuery.data?.username ?? null;
  const readOnly = gitlabUserQuery.readOnly || !actions.enabled;
  const captureUserRead = gitlabUserQuery.captureCurrent;
  const captureCurrent = (captureReadOverride?: () => () => boolean) => {
    const captureRead = captureReadOverride === undefined ? captureUserRead : captureReadOverride;
    const lease = actions.tryCapture();
    const readIsCurrent = captureRead();
    return () => Boolean(lease?.isCurrent() && readIsCurrent());
  };
  const approvals = approvalsQuery.data;
  const iApproved = Boolean(
    currentUsername &&
    approvals?.approved_by?.some(
      (entry) => entry.user?.username === currentUsername,
    ),
  );

  const approvalMutation = useMutation({
    mutationFn: async (action: 'approve' | 'unapprove') => {
      if (readOnly || approvalsQuery.readOnly) throw new Error('Verify this Space before updating approval.');
      const isCurrent = captureCurrent(approvalsQuery.captureCurrent);
      if (!isCurrent()) return isCurrent;
      await (action === 'approve'
        ? approveMr(runtimeUrl, mr.project_id, mr.iid)
        : unapproveMr(runtimeUrl, mr.project_id, mr.iid));
      return isCurrent;
    },
    onSuccess: (isCurrent) => {
      if (!isCurrent()) return;
      setApprovalError(null);
      void queryClient.invalidateQueries({
        queryKey: ['mr-hub', 'approvals', runtimeUrl, mr.project_id, mr.iid],
      });
    },
    onError: (err) => {
      setApprovalError(err instanceof Error ? err.message : 'Approval failed');
    },
  });

  const [mergeError, setMergeError] = useState<string | null>(null);
  const mergeMutation = useMutation({
    // Pass the head SHA we are showing: GitLab 409s if new commits landed
    // since, which is what stops merging work the reviewer never saw.
    mutationFn: async (mergeWhenPipelineSucceeds: boolean) => {
      if (readOnly) throw new Error('Verify this Space before merging.');
      const isCurrent = captureCurrent();
      if (!isCurrent()) return null;
      const result = await mergeMr(runtimeUrl, mr.project_id, mr.iid, {
        sha: mr.sha ?? null,
        mergeWhenPipelineSucceeds,
      });
      return { result, isCurrent };
    },
    onSuccess: (completed) => {
      if (!completed?.isCurrent()) return;
      const { result } = completed;
      setMergeError(null);
      notify.success(
        result.state === 'merged'
          ? `!${mr.iid} merged.`
          : `!${mr.iid} will merge when the pipeline succeeds.`,
      );
      void queryClient.invalidateQueries({ queryKey: ['mr-hub'] });
    },
    onError: (err) => {
      setMergeError(err instanceof Error ? err.message : 'Merge failed');
    },
  });

  const confirmAndMerge = async (mergeWhenPipelineSucceeds: boolean) => {
    const context = reviewContext.tryCapture();
    const isCurrent = captureCurrent();
    if (!context || !isCurrent()) return;
    const ok = await confirm({
      title: mergeWhenPipelineSucceeds
        ? `Merge !${mr.iid} when CI passes?`
        : `Merge !${mr.iid}?`,
      description: mergeWhenPipelineSucceeds
        ? `${mr.source_branch} will merge into ${mr.target_branch} automatically once its pipeline succeeds.`
        : `${mr.source_branch} will be merged into ${mr.target_branch} now. This cannot be undone from here.`,
      confirmLabel: mergeWhenPipelineSucceeds ? 'Queue merge' : 'Merge',
    });
    if (!ok) return;
    if (!isCurrent()) {
      if (context.isCurrent()) setMergeError('MR head changed while confirmation was open. Review the current commit and confirm again.');
      return;
    }
    mergeMutation.mutate(mergeWhenPipelineSucceeds);
  };

  // Drop results panels, composer draft, and in-flight polls when the selected MR changes.
  useEffect(() => {
    pollGenerationRef.current += 1;
    setComposerOpen(false);
    setDraft('');
    setStatus({ kind: 'idle' });
    setReplies([]);
    setShowReplies(true);
    setApprovalError(null);
    return () => { pollGenerationRef.current += 1; };
  }, [mrKey]);

  useEffect(() => {
    pollGenerationRef.current += 1;
    setReplies(previous => previous.some(reply => reply.status === 'waiting')
      ? previous.map(reply => reply.status === 'waiting' ? {
        ...reply, status: 'cancelled', body: 'MR head changed. Trigger again for the current commit.',
      } : reply) : previous);
  }, [mr.sha]);

  const updateReply = (kind: BotReply['kind'], patch: Partial<BotReply>) =>
    setReplies((prev) => {
      const idx = prev.findIndex((r) => r.kind === kind);
      if (idx === -1) return prev;
      const next = prev.slice();
      next[idx] = { ...next[idx], ...patch };
      return next;
    });

  const post = useMutation({
    mutationFn: async (body: string) => {
      if (readOnly) throw new Error('Verify this Space before posting.');
      const isCurrent = captureCurrent();
      if (!isCurrent()) return isCurrent;
      await postMrComment(runtimeUrl, mr.project_id, mr.iid, body);
      return isCurrent;
    },
    onSuccess: (isCurrent, body) => {
      if (!isCurrent()) return;
      setStatus({
        kind: 'ok',
        label:
          body === 'ci'
            ? 'Pipeline trigger posted'
            : body === 'MergeCheck'
              ? 'Merge check posted'
              : 'Comment posted',
      });
      setDraft('');
      setComposerOpen(false);
      queryClient.invalidateQueries({
        queryKey: mrReviewDiscussionsQueryKey(runtimeUrl, mr),
      });
      window.setTimeout(() => { if (isCurrent()) setStatus({ kind: 'idle' }); }, 3000);
    },
    onError: (err) =>
      setStatus({
        kind: 'err',
        message: err instanceof Error ? err.message : 'Failed',
      }),
  });

  const startTrigger = async (kind: 'ci' | 'mergecheck') => {
    const isCurrent = captureCurrent();
    if (!isCurrent()) return;
    const pollGen = pollGenerationRef.current;
    const isCancelled = () => !isCurrent() || pollGen !== pollGenerationRef.current;

    const body = kind === 'ci' ? 'ci' : 'MergeCheck';
    setReplies((prev) => [
      ...prev.filter((r) => r.kind !== kind),
      { kind, postedAt: new Date().toISOString(), status: 'waiting' as const },
    ]);
    setShowReplies(true);
    let triggerIso = new Date().toISOString();
    try {
      await post.mutateAsync(body);
      if (isCancelled()) return;
      triggerIso = new Date().toISOString();
      updateReply(kind, { postedAt: triggerIso });
    } catch {
      if (isCancelled()) return;
      updateReply(kind, { status: 'timeout', body: 'Failed to post.' });
      return;
    }
    const note = await waitForBotReply(runtimeUrl, mr, triggerIso, kind, {
      intervalMs: 3000,
      timeoutMs: 300000,
      isCancelled,
    });
    if (isCancelled()) return;
    if (note) {
      updateReply(kind, {
        status: 'responded',
        body: note.body,
        authorUsername: note.author?.username,
      });
    } else {
      updateReply(kind, {
        status: 'timeout',
        body: 'No final reply detected within 5 minutes. Check GitLab directly.',
      });
    }
  };

  const fireFreeform = () => {
    const body = draft.trim();
    if (body) post.mutate(body);
  };

  const panelCount = replies.length;

  return (
    <div className="flex shrink-0 flex-col gap-2 px-4 py-3.5">
      {confirmDialog}
      <span className="flex items-center gap-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
        <SiGitlab aria-hidden="true" className="size-3" />
        GitLab actions
      </span>
      <div className="grid grid-cols-2 items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          className="h-8 w-full justify-center text-xs"
          onClick={() => startTrigger('ci')}
          disabled={
            readOnly ||
            post.isPending ||
            replies.find((r) => r.kind === 'ci')?.status === 'waiting'
          }
          title="Post 'ci' to trigger the GitLab CI bot"
        >
          {replies.find((r) => r.kind === 'ci')?.status === 'waiting' ? (
            <Loader2 data-icon="inline-start" className="animate-spin" />
          ) : (
            <PlayCircle data-icon="inline-start" />
          )}
          Run pipeline
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-8 w-full justify-center text-xs"
          onClick={() => startTrigger('mergecheck')}
          disabled={
            readOnly ||
            post.isPending ||
            replies.find((r) => r.kind === 'mergecheck')?.status === 'waiting'
          }
          title="Post 'MergeCheck' and wait for the bot's final verdict"
        >
          {replies.find((r) => r.kind === 'mergecheck')?.status ===
          'waiting' ? (
            <Loader2 data-icon="inline-start" className="animate-spin" />
          ) : (
            <CheckCheck data-icon="inline-start" />
          )}
          Merge check
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-8 w-full justify-center text-xs"
          onClick={() => { if (captureCurrent()()) onOpenBuild(); }}
          disabled={readOnly}
          title="Open pipelines and job logs in Build"
        >
          <Activity data-icon="inline-start" />
          Pipeline status
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-8 w-full justify-center text-xs"
          onClick={() => setComposerOpen((v) => !v)}
          disabled={readOnly || post.isPending}
        >
          <MessageSquarePlus data-icon="inline-start" />
          {composerOpen ? 'Hide' : 'Comment'}
        </Button>
        <Button
          size="sm"
          variant={iApproved ? 'secondary' : 'outline'}
          className="h-8 w-full justify-center text-xs"
          onClick={() =>
            approvalMutation.mutate(iApproved ? 'unapprove' : 'approve')
          }
          disabled={readOnly || approvalsQuery.readOnly || approvalMutation.isPending}
          title={
            iApproved
              ? 'Remove your GitLab approval'
              : 'Approve this merge request on GitLab'
          }
        >
          {approvalMutation.isPending ? (
            <Loader2 data-icon="inline-start" className="animate-spin" />
          ) : iApproved ? (
            <ThumbsDown data-icon="inline-start" />
          ) : (
            <ThumbsUp data-icon="inline-start" />
          )}
          {iApproved ? 'Unapprove' : 'Approve'}
        </Button>
        <Button
          size="sm"
          variant="default"
          className="h-8 w-full justify-center text-xs"
          onClick={() => void confirmAndMerge(false)}
          disabled={
            readOnly ||
            mergeMutation.isPending ||
            mr.state !== 'opened' ||
            Boolean(mr.draft)
          }
          title={
            mr.draft
              ? 'Draft MRs cannot be merged'
              : mr.state !== 'opened'
                ? `This MR is ${mr.state}`
                : `Merge ${mr.source_branch} into ${mr.target_branch}`
          }
        >
          {mergeMutation.isPending ? (
            <Loader2 data-icon="inline-start" className="animate-spin" />
          ) : (
            <GitMerge data-icon="inline-start" />
          )}
          Merge
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-8 w-full justify-center text-xs"
          onClick={() => void confirmAndMerge(true)}
          disabled={
            readOnly ||
            mergeMutation.isPending ||
            mr.state !== 'opened' ||
            Boolean(mr.draft)
          }
          title="Merge automatically once the pipeline succeeds"
        >
          <Clock data-icon="inline-start" />
          Auto-merge
        </Button>
        {mergeError ? (
          <Alert variant="destructive" className="col-span-2 py-2">
            <AlertDescription>{mergeError}</AlertDescription>
          </Alert>
        ) : null}
        {approvals && typeof approvals.approvals_left === 'number' ? (
          <Badge
            variant="secondary"
            className="col-span-2 w-fit text-xs font-normal"
          >
            {approvals.approved_by?.length ?? 0} approved
            {approvals.approvals_left > 0
              ? ` · ${approvals.approvals_left} left`
              : ' · ready'}
          </Badge>
        ) : null}
        {approvalError ? (
          <Alert variant="destructive" className="col-span-2 py-2">
            <AlertDescription>{approvalError}</AlertDescription>
          </Alert>
        ) : null}
        {status.kind === 'ok' ? (
          <Alert className="col-span-2 py-2">
            <AlertDescription>✓ {status.label}</AlertDescription>
          </Alert>
        ) : null}
        {status.kind === 'err' ? (
          <Alert variant="destructive" className="col-span-2 py-2">
            <AlertDescription>{status.message}</AlertDescription>
          </Alert>
        ) : null}
        {panelCount > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setShowReplies((v) => !v)}
            className="col-span-2 ml-auto h-7 text-xs"
          >
            {showReplies ? (
              <ChevronUp data-icon="inline-start" />
            ) : (
              <ChevronDown data-icon="inline-start" />
            )}
            Results ({panelCount})
          </Button>
        ) : null}
      </div>

      {composerOpen ? (
        <Card className="shadow-none">
          <CardContent className="flex flex-col gap-1.5 p-2">
            <Textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Comment to post on this MR (Markdown supported)…"
              rows={3}
              disabled={post.isPending}
              className="min-h-[60px] resize-y text-sm"
            />
            <div className="flex items-center justify-end gap-1.5">
              <Button
                size="sm"
                variant="ghost"
                className="h-7 text-xs"
                onClick={() => {
                  setDraft('');
                  setComposerOpen(false);
                }}
                disabled={post.isPending}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                className="h-7 w-full justify-center gap-1.5 text-xs"
                onClick={fireFreeform}
                disabled={readOnly || !draft.trim() || post.isPending}
              >
                {post.isPending ? (
                  <Loader2 data-icon="inline-start" className="animate-spin" />
                ) : (
                  <Send data-icon="inline-start" />
                )}
                Post
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {showReplies && replies.length > 0 ? (
        <ScrollArea className="max-h-48">
          <div className="flex flex-col gap-1.5">
            {replies.map((r) => (
              <Card key={r.kind} className="bg-muted/40 shadow-none">
                <CardHeader className="flex-row items-center justify-between gap-2 p-3 pb-1">
                  <CardTitle className="text-xs uppercase tracking-wide">
                    {r.kind === 'ci' ? 'Pipeline Trigger' : 'Merge Check'} bot
                    {r.authorUsername ? ` · @${r.authorUsername}` : ''}
                  </CardTitle>
                  {r.status === 'waiting' ? (
                    <Badge
                      variant="secondary"
                      className="gap-1 text-xs font-normal"
                    >
                      <Loader2 className="size-3 animate-spin" /> waiting…
                    </Badge>
                  ) : (
                    <Badge
                      variant={r.status === 'responded' ? 'default' : 'outline'}
                      className="text-xs"
                    >
                      {r.status === 'timeout' ? 'timed out' : r.status === 'cancelled' ? 'cancelled' : 'received'}
                    </Badge>
                  )}
                </CardHeader>
                {r.body ? (
                  <CardContent className="px-3 pb-3 pt-1">
                    <pre className="whitespace-pre-wrap text-xs leading-snug">
                      {r.body}
                    </pre>
                  </CardContent>
                ) : null}
              </Card>
            ))}

          </div>
        </ScrollArea>
      ) : null}
    </div>
  );
}
