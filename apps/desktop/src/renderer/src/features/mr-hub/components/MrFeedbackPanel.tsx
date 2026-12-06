import { useEffect, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  CheckCircle2,
  Loader2,
  MessageSquareWarning,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/ui/alert";
import { Avatar, AvatarFallback, AvatarImage } from "@/ui/avatar";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/ui/card";
import { ScrollArea } from "@/ui/scroll-area";
import { Separator } from "@/ui/separator";
import { Switch } from "@/ui/switch";
import { Label } from "@/ui/label";
import { MarkdownResponse } from "@/features/chat/components/message-bubble/markdown-response";
import { setMrDiscussionResolved } from "../api";
import { MrDiscussionReply } from "./MrDiscussionReply";
import { useMrReviewDiscussions } from "../hooks/use-mr-review-discussions";
import { useMrActionOwner } from "../hooks/use-mr-action-owner";
import { dispatchMrLauncherAction } from "../lib/mr-launcher-events";
import {
  orderReviewThreads,
  type ReviewAuthor,
  type ReviewThread,
} from "../lib/review-discussions";
import type { MergeRequestSummary } from "../types";

interface MrFeedbackPanelProps {
  mr: MergeRequestSummary;
  onOpenThread: (threadId: string) => void;
}

function authorLabel(author?: ReviewAuthor): string {
  return author?.name ?? author?.username ?? "Reviewer";
}

function authorInitials(author?: ReviewAuthor): string {
  return (
    authorLabel(author)
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join("") || "R"
  );
}

function formatTimestamp(value?: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function threadPath(thread: ReviewThread): string | null {
  return thread.position?.newPath ?? thread.position?.oldPath ?? null;
}

export function MrFeedbackPanel({ mr, onOpenThread }: MrFeedbackPanelProps) {
  const { query, threads, inlineThreads } = useMrReviewDiscussions(mr);
  const actions = useMrActionOwner(['resolve-feedback', mr.web_url, mr.project_id, mr.iid]);
  const [showResolved, setShowResolved] = useState(false);

  useEffect(() => {
    setShowResolved(false);
  }, [mr.project_id, mr.iid]);

  const resolvedCount = useMemo(
    () => threads.filter((thread) => thread.resolved).length,
    [threads],
  );
  const visibleThreads = useMemo(() => {
    const orderedInline = orderReviewThreads(inlineThreads);
    const general = threads.filter((thread) => !thread.position);
    const ordered = [...orderedInline, ...general];
    return showResolved
      ? ordered
      : ordered.filter((thread) => !thread.resolved);
  }, [inlineThreads, showResolved, threads]);

  const resolveMutation = useMutation({
    mutationFn: async (input: { threadId: string; resolved: boolean; runtimeUrl: string; isCurrent: () => boolean }) => {
      if (!input.isCurrent()) return;
      await setMrDiscussionResolved(
        input.runtimeUrl,
        mr.project_id,
        mr.iid,
        input.threadId,
        input.resolved,
      );
    },
    onSuccess: async (_result, input) => {
      if (!input.isCurrent()) return;
      await query.refetch();
    },
  });
  const resolveThread = (threadId: string, resolved: boolean) => {
    const lease = actions.tryCapture();
    if (query.readOnly || !lease) return;
    const readIsCurrent = query.captureCurrent();
    const isCurrent = () => lease.isCurrent() && readIsCurrent();
    if (isCurrent()) resolveMutation.mutate({ threadId, resolved, runtimeUrl: lease.owner.runtimeUrl, isCurrent });
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-end gap-2 px-4 py-2.5">
        {resolvedCount > 0 ? (
          <Badge variant="outline" className="font-normal">
            {resolvedCount} resolved
          </Badge>
        ) : null}
        <Switch
          id="show-resolved-feedback"
          checked={showResolved}
          onCheckedChange={setShowResolved}
        />
        <Label htmlFor="show-resolved-feedback" className="text-xs font-normal">
          Show resolved
        </Label>
      </div>
      <Separator />

      <ScrollArea className="min-h-0 flex-1 px-4 py-3">
        {query.isPending && query.isFetching && !query.data ? (
          <Alert>
            <Loader2 className="animate-spin" />
            <AlertTitle>Loading feedback</AlertTitle>
            <AlertDescription>
              Fetching the latest GitLab review threads…
            </AlertDescription>
          </Alert>
        ) : query.isError && !query.data ? (
          <Alert variant="destructive">
            <MessageSquareWarning />
            <AlertTitle>Could not load review feedback</AlertTitle>
            <AlertDescription>
              {(query.error as Error).message}
            </AlertDescription>
          </Alert>
        ) : !query.data ? (
          <Alert><AlertDescription>Connect this Space to load review feedback.</AlertDescription></Alert>
        ) : visibleThreads.length === 0 ? (
          <Alert>
            <CheckCircle2 />
            <AlertTitle>No unresolved feedback</AlertTitle>
            <AlertDescription>
              {resolvedCount > 0
                ? "Turn on Show resolved to view completed discussions."
                : "There are no review threads on this merge request."}
            </AlertDescription>
          </Alert>
        ) : (
          <ul className="flex flex-col gap-2">
            {visibleThreads.map((thread) => {
              const path = threadPath(thread);
              const line = thread.position?.line;
              const location = path
                ? line && line > 0
                  ? `${path}:${line}`
                  : path
                : null;
              const resolvePending =
                resolveMutation.isPending &&
                resolveMutation.variables?.threadId === thread.id;
              const actionError =
                resolveMutation.isError &&
                      resolveMutation.variables?.threadId === thread.id &&
                      resolveMutation.variables.isCurrent()
                    ? resolveMutation.error
                    : null;
              return (
                <li key={thread.id}>
                  <Card className="min-w-0 overflow-hidden shadow-none">
                    <CardHeader className="gap-1.5 px-3 py-2.5">
                      <div className="flex min-w-0 items-start gap-2">
                        <div className="min-w-0 flex-1">
                          {location ? (
                            <CardTitle className="min-w-0">
                              <Button
                                type="button"
                                variant="link"
                                size="sm"
                                className="h-auto min-w-0 justify-start p-0 font-mono text-xs"
                                title={`Open ${location} in the diff`}
                                onClick={() => onOpenThread(thread.id)}
                              >
                                <span className="truncate">{location}</span>
                              </Button>
                            </CardTitle>
                          ) : (
                            <>
                              <CardTitle className="truncate font-mono text-xs">
                                General discussion
                              </CardTitle>
                              <CardDescription className="mt-1 text-xs">
                                Merge request overview
                              </CardDescription>
                            </>
                          )}
                        </div>
                        {thread.resolved ? (
                          <Badge variant="outline" className="shrink-0">
                            Resolved
                          </Badge>
                        ) : null}
                        <Badge
                          variant={thread.resolved ? "outline" : "secondary"}
                          className="shrink-0"
                        >
                          {thread.notes.length}{" "}
                          {thread.notes.length === 1 ? "comment" : "comments"}
                        </Badge>
                      </div>
                    </CardHeader>

                    <CardContent className="flex min-w-0 flex-col gap-2 px-3 py-2">
                      {thread.notes.map((note, index) => {
                        const timestamp = formatTimestamp(note.createdAt);
                        return (
                          <div
                            key={note.id}
                            className="flex min-w-0 flex-col gap-2"
                          >
                            {index > 0 ? <Separator /> : null}
                            <div className="flex min-w-0 items-center gap-2">
                              <Avatar className="size-6">
                                {note.author?.avatarUrl ? (
                                  <AvatarImage
                                    src={note.author.avatarUrl}
                                    alt={authorLabel(note.author)}
                                  />
                                ) : null}
                                <AvatarFallback className="text-2xs">
                                  {authorInitials(note.author)}
                                </AvatarFallback>
                              </Avatar>
                              <span className="truncate text-xs font-medium">
                                {authorLabel(note.author)}
                              </span>
                              {timestamp ? (
                                <time
                                  className="ml-auto shrink-0 text-2xs text-muted-foreground"
                                  dateTime={note.createdAt}
                                  title={timestamp}
                                >
                                  {timestamp}
                                </time>
                              ) : null}
                            </div>
                            <MarkdownResponse className="mr-hub-review-comment-markdown min-w-0 text-xs">
                              {note.body}
                            </MarkdownResponse>
                          </div>
                        );
                      })}
                    </CardContent>

                    <CardFooter className="flex flex-col items-stretch gap-2 px-3 py-2.5">
                      <MrDiscussionReply mr={mr} threadId={thread.id}
                        canResolve={thread.resolvable && !thread.resolved}
                        readOnly={query.readOnly} onPosted={() => { void query.refetch(); }}>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={query.readOnly}
                          onClick={() =>
                            dispatchMrLauncherAction("address-review")
                          }
                        >
                          <Sparkles data-icon="inline-start" />
                          Fix with Cairnly
                        </Button>
                        {thread.resolvable ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={query.readOnly || resolvePending}
                            onClick={() =>
                              resolveThread(thread.id, !thread.resolved)
                            }
                          >
                            {resolvePending ? (
                              <Loader2
                                data-icon="inline-start"
                                className="animate-spin"
                              />
                            ) : thread.resolved ? (
                              <RotateCcw data-icon="inline-start" />
                            ) : (
                              <CheckCircle2 data-icon="inline-start" />
                            )}
                            {thread.resolved ? "Reopen" : "Resolve"}
                          </Button>
                        ) : null}
                      </MrDiscussionReply>

                      {actionError ? (
                        <Alert variant="destructive">
                          <AlertDescription>
                            {actionError instanceof Error
                              ? actionError.message
                              : "Could not update this discussion."}
                          </AlertDescription>
                        </Alert>
                      ) : null}
                    </CardFooter>
                  </Card>
                </li>
              );
            })}
          </ul>
        )}
      </ScrollArea>
    </div>
  );
}
