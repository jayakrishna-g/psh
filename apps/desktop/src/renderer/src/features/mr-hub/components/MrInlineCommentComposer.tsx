/**
 * Post a review comment anchored to a line of the MR diff.
 *
 * Existing threads render through Pierre's line-annotation API. Creation stays
 * in this explicit composer for now so reviewers can use the server's unique
 * anchor-text fallback when a rebased MR makes line numbers unreliable.
 */

import { useState } from 'react';
import { MessageSquarePlus, Loader2, Check } from 'lucide-react';
import { Button } from '@/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/ui/card';
import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import { Input } from '@/ui/input';
import { Label } from '@/ui/label';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/select';
import { Textarea } from '@/ui/textarea';
import { notify } from '@/features/notifications/notification-toast';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { postMrInlineComment } from '../api';
import { useMrReviewDraft } from '../hooks/use-mr-review-draft';
import type { MergeRequestSummary } from '../types';

type Side = 'new' | 'old' | 'auto';

interface MrInlineCommentComposerProps {
  readOnly?: boolean;
  mr: MergeRequestSummary;
  runtimeUrl: string | null;
  /** File currently selected in the diff tree, if any. */
  filePath: string | null;
  /** Commit of the displayed diff, not just the latest MR detail. */
  diffHeadSha?: string | null;
  onPosted?: () => void;
}

export function MrInlineCommentComposer(props: MrInlineCommentComposerProps) {
  const { activeSpace } = useActiveSpace();
  const accountId = useUser()?.id;
  return <MrInlineCommentEditor {...props}
    key={JSON.stringify([accountId, activeSpace.id, props.mr.web_url, props.mr.project_id, props.mr.iid, props.filePath])}
    readOnly={props.readOnly || props.runtimeUrl !== activeSpace.runtimeUrl} />;
}

function MrInlineCommentEditor({
  mr,
  runtimeUrl,
  filePath,
  diffHeadSha,
  onPosted,
  readOnly = false,
}: MrInlineCommentComposerProps) {
  const headSha = diffHeadSha === undefined ? mr.sha ?? null : diffHeadSha;
  const { draft, update, clear, post, pending, canPost, sourceError } = useMrReviewDraft({
    mr, target: ['inline', filePath ?? ''],
    readOnly: readOnly || !runtimeUrl || !filePath, onPosted,
    send: (url, submitted) => {
      if (!filePath) throw new Error('Pick a changed file first.');
      if (submitted.headSha !== headSha) throw new Error('The diff has changed. Choose a current line or anchor before posting.');
      const { line, anchorText, body, side } = submitted;
      const parsedLine = line.trim() ? Number.parseInt(line.trim(), 10) : null;
      if (
        line.trim() &&
        (!Number.isFinite(parsedLine) || (parsedLine as number) <= 0)
      ) {
        throw new Error('Line must be a positive number.');
      }
      if (parsedLine === null && !anchorText.trim()) {
        throw new Error(
          'Give a line number or some anchor text to attach the comment to.',
        );
      }
      return postMrInlineComment(url, mr.project_id, mr.iid, {
        body: body.trim(),
        filePath,
        line: parsedLine,
        anchorText: anchorText.trim() || null,
        side,
      });
    },
  });
  const { body, line, anchorText, side } = draft;
  const hasContent = Boolean(body || line || anchorText);
  const [open, setOpen] = useState(hasContent);
  const diffChanged = hasContent && draft.headSha !== headSha;

  if (sourceError) return <Alert><AlertDescription>{sourceError}</AlertDescription></Alert>;

  if (!open) {
    return (
      <Button
        size="sm"
        variant="outline"
        className="h-7 gap-1.5 text-xs"
        disabled={!filePath}
        title={
          filePath
            ? `Comment on a line of ${filePath}`
            : 'Select a changed file to comment on one of its lines'
        }
        onClick={() => {
          if (!hasContent) update({ headSha });
          post.reset();
          setOpen(true);
        }}
      >
        <MessageSquarePlus data-icon="inline-start" />
        Inline comment
      </Button>
    );
  }

  const disabled = !canPost || pending || diffChanged || !body.trim();
  return (
    <Card className="w-full bg-muted/20 shadow-none">
      <CardHeader className="gap-1.5 p-2">
        <CardTitle className="truncate" title={filePath ?? ''}>{filePath ?? 'No file selected'}</CardTitle>
        <CardDescription>{canPost ? 'Draft kept in this Space for this app session.' : 'Draft kept. Reconnect and verify this Space to post.'}</CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-1.5 px-2 pb-2">
        {diffChanged && <Alert>
          <AlertTitle>The diff has changed</AlertTitle>
          <AlertDescription>Your comment is kept. Reset its old line and anchor, then choose a location in the current diff.</AlertDescription>
          <Button size="sm" variant="outline" disabled={!canPost} onClick={() => update({ headSha, line: '', anchorText: '' })}>Use current diff</Button>
        </Alert>}
        <Label htmlFor="inline-comment-body" className="sr-only">
          Review comment
        </Label>
        <Textarea
          id="inline-comment-body"
          className="min-h-16 text-xs"
          placeholder="What should change here?"
          value={body}
          onChange={(event) => update({ body: event.target.value })}
        />

        <div className="flex flex-wrap items-center gap-1.5">
          <Label htmlFor="inline-comment-line" className="sr-only">
            Line number
          </Label>
          <Input
            id="inline-comment-line"
            className="h-7 w-24 text-xs"
            inputMode="numeric"
            placeholder="Line"
            value={line}
            onChange={(event) => update({ line: event.target.value })}
          />
          <Label htmlFor="inline-comment-anchor" className="sr-only">
            Anchor text
          </Label>
          <Input
            id="inline-comment-anchor"
            className="h-7 min-w-40 flex-1 text-xs"
            placeholder="…or unique text from the line"
            value={anchorText}
            onChange={(event) => update({ anchorText: event.target.value })}
          />
          <Select
            value={side}
            onValueChange={(value) => update({ side: value as Side })}
          >
            <SelectTrigger
              className="h-7 w-24 text-xs"
              title="Which side of the diff the line is on"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
              <SelectItem value="auto">Auto</SelectItem>
              <SelectItem value="new">Added</SelectItem>
              <SelectItem value="old">Removed</SelectItem>
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>
        {post.isError && <Alert variant="destructive"><AlertDescription>{post.error.message}</AlertDescription></Alert>}
      </CardContent>

      <CardFooter className="justify-end gap-1.5 px-2 pb-2">
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          onClick={() => setOpen(false)}
        >
          Cancel
        </Button>
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => { clear(); post.reset(); setOpen(false); }}>Discard draft</Button>
        <Button
          size="sm"
          className="h-7 gap-1.5 text-xs"
          onClick={() => post.mutate(draft, { onSuccess: result => {
            if (!result.isCurrent()) return;
            notify.success('Inline comment posted to GitLab.');
            if (result.cleared) setOpen(false);
          } })}
          disabled={disabled}
        >
          {pending ? (
            <Loader2 data-icon="inline-start" className="animate-spin" />
          ) : (
            <Check data-icon="inline-start" />
          )}
          Post to GitLab
        </Button>
      </CardFooter>
    </Card>
  );
}
