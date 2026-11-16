import { useState, type ReactNode } from 'react';
import { Loader2, Reply, Send } from 'lucide-react';
import { Button } from '@/ui/button';
import { Label } from '@/ui/label';
import { Textarea } from '@/ui/textarea';
import { Switch } from '@/ui/switch';
import { Alert, AlertDescription } from '@/ui/alert';
import { postMrDiscussionReply } from '../api';
import { useMrReviewDraft } from '../hooks/use-mr-review-draft';
import type { MergeRequestSummary } from '../types';

export function MrDiscussionReply({ mr, threadId, canResolve, readOnly, onPosted, children }: {
  mr: MergeRequestSummary;
  threadId: string;
  canResolve: boolean;
  readOnly: boolean;
  onPosted: () => void;
  children: ReactNode;
}) {
  const { draft, update, clear, post, pending, canPost, sourceError } = useMrReviewDraft({
    mr, target: ['reply', threadId], readOnly, onPosted,
    send: (runtimeUrl, submitted) => postMrDiscussionReply(runtimeUrl, mr.project_id, mr.iid, threadId, {
      body: submitted.body.trim(), resolve: canResolve && submitted.resolve,
    }),
  });
  const [open, setOpen] = useState(() => Boolean(draft.body));
  const [focusOnOpen, setFocusOnOpen] = useState(false);
  if (sourceError) return <Alert><AlertDescription>{sourceError}</AlertDescription></Alert>;
  return <>
    <div className="flex flex-wrap gap-1.5">
      <Button type="button" size="sm" onClick={() => { post.reset(); setFocusOnOpen(true); setOpen(true); }}>
        <Reply data-icon="inline-start" />Reply
      </Button>
      {children}
    </div>
    {open && <div className="flex flex-col gap-2">
      <Label htmlFor={`feedback-reply-${threadId}`} className="sr-only">Reply to review thread</Label>
      <Textarea id={`feedback-reply-${threadId}`} value={draft.body}
        onChange={event => update({ body: event.target.value })} placeholder="Write a Markdown reply…"
        className="min-h-20" autoFocus={focusOnOpen} aria-describedby={`reply-hint-${threadId}`} />
      <p id={`reply-hint-${threadId}`} className="text-xs text-muted-foreground">
        {canPost ? 'Draft kept in this Space for this app session.' : 'Draft kept. Reconnect and verify this Space to send.'}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {canResolve && <>
          <Switch id={`resolve-after-reply-${threadId}`} checked={draft.resolve} onCheckedChange={resolve => update({ resolve })} />
          <Label htmlFor={`resolve-after-reply-${threadId}`}>Resolve after replying</Label>
        </>}
        <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={() => setOpen(false)}>Cancel</Button>
        <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => { clear(); post.reset(); setOpen(false); }}>Discard draft</Button>
        <Button type="button" size="sm" disabled={!canPost || pending || !draft.body.trim()}
          onClick={() => post.mutate(draft, { onSuccess: result => {
            if (result.cleared && result.isCurrent()) setOpen(false);
          } })}>
          {pending ? <Loader2 data-icon="inline-start" className="animate-spin" /> : <Send data-icon="inline-start" />}
          Send reply
        </Button>
      </div>
      {post.isError && <Alert variant="destructive"><AlertDescription>{post.error.message}</AlertDescription></Alert>}
    </div>}
  </>;
}
