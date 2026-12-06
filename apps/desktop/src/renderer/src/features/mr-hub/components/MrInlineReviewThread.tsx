import { useCallback } from "react";
import { MessageSquare, Sparkles } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/ui/avatar";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/ui/card";
import { Separator } from "@/ui/separator";
import { MarkdownResponse } from "@/features/chat/components/message-bubble/markdown-response";
import { dispatchMrLauncherAction } from "../lib/mr-launcher-events";
import type { ReviewAuthor, ReviewThread } from "../lib/review-discussions";

interface MrInlineReviewThreadProps {
  readOnly?: boolean;
  thread: ReviewThread;
  onElementChange?: (threadId: string, element: HTMLDivElement | null) => void;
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

export function MrInlineReviewThread({
  thread,
  onElementChange,
  readOnly = false,
}: MrInlineReviewThreadProps) {
  const filePath =
    thread.position?.side === "deletions"
      ? (thread.position.oldPath ?? thread.position.newPath)
      : (thread.position?.newPath ?? thread.position?.oldPath);
  const setCardRef = useCallback(
    (element: HTMLDivElement | null) => onElementChange?.(thread.id, element),
    [onElementChange, thread.id],
  );

  return (
    <Card
      ref={setCardRef}
      data-review-thread-id={thread.id}
      tabIndex={-1}
      role="group"
      aria-label={
        filePath && thread.position
          ? `Review thread on ${filePath}, line ${thread.position.line}`
          : "Review thread"
      }
      className="m-2 min-w-0 overflow-hidden rounded-lg shadow-none focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
    >
      <CardHeader className="flex-row items-center gap-2 border-b px-3 py-2">
        <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" />
        <CardTitle className="text-xs">Review thread</CardTitle>
        {thread.notes.length > 1 ? (
          <Badge variant="secondary" className="h-5 px-1.5 text-2xs">
            {thread.notes.length} comments
          </Badge>
        ) : null}
        {thread.resolved ? (
          <Badge variant="secondary" className="ml-auto h-5 px-1.5 text-2xs">
            Resolved
          </Badge>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={readOnly}
            className="ml-auto h-6 text-xs"
            onClick={() => dispatchMrLauncherAction("address-review")}
            title="Ask Cairnly to address review feedback"
          >
            <Sparkles data-icon="inline-start" />
            Fix with Cairnly
          </Button>
        )}
      </CardHeader>

      <CardContent className="flex flex-col gap-2 p-3">
        {thread.notes.map((note, index) => {
          const timestamp = formatTimestamp(note.createdAt);
          return (
            <div key={note.id} className="flex min-w-0 flex-col gap-2">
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
                {note.author?.username &&
                note.author.username !== note.author.name ? (
                  <span className="truncate text-2xs text-muted-foreground">
                    @{note.author.username}
                  </span>
                ) : null}
                {timestamp ? (
                  <time
                    dateTime={note.createdAt}
                    title={timestamp}
                    className="ml-auto shrink-0 text-2xs text-muted-foreground"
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
    </Card>
  );
}
