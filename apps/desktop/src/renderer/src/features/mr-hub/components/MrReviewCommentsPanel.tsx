import { Loader2, MessageSquare, Sparkles } from "lucide-react";
import { Alert, AlertDescription } from "@/ui/alert";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/ui/card";
import { ScrollArea } from "@/ui/scroll-area";
import { Separator } from "@/ui/separator";
import { MarkdownResponse } from "@/features/chat/components/message-bubble/markdown-response";
import { useMrReviewDiscussions } from "../hooks/use-mr-review-discussions";
import { dispatchMrLauncherAction } from "../lib/mr-launcher-events";
import type { MergeRequestSummary } from "../types";

interface MrReviewCommentsPanelProps {
  mr: MergeRequestSummary;
}

export function MrReviewCommentsPanel({ mr }: MrReviewCommentsPanelProps) {
  const { query, generalThreads } = useMrReviewDiscussions(mr);
  const generalNotes = generalThreads.flatMap((thread) =>
    thread.notes.map((note) => ({ note, thread })),
  );

  // File-anchored threads render through Pierre annotations. If GitLab has no
  // overview-level notes, leave the rail space to the other action panels.
  if (!query.isPending && !query.isError && generalNotes.length === 0) {
    return null;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-transparent">
      <div className="sticky top-0 z-10 flex items-center gap-1.5 bg-background/95 px-4 py-2.5 backdrop-blur-sm">
        <MessageSquare className="size-3.5 text-muted-foreground" />
        <span className="text-xs font-medium">General comments</span>
        {query.isFetching ? (
          <Loader2 className="size-3 animate-spin text-muted-foreground" />
        ) : null}
        <Badge variant="secondary" className="ml-auto h-5 text-xs font-normal">
          {generalNotes.length}
        </Badge>
        {generalNotes.length > 0 ? (
          <Button
            size="sm"
            variant="outline"
            className="ml-2 h-6 shrink-0 text-xs"
            onClick={() => dispatchMrLauncherAction("address-review")}
          >
            <Sparkles data-icon="inline-start" />
            Fix with Cairnly
          </Button>
        ) : null}
      </div>
      <Separator />

      <ScrollArea className="min-h-0 flex-1 px-4 py-2">
        {query.isPending ? (
          <Alert>
            <AlertDescription>Loading discussions…</AlertDescription>
          </Alert>
        ) : query.isError ? (
          <Alert variant="destructive">
            <AlertDescription>
              {(query.error as Error).message}
            </AlertDescription>
          </Alert>
        ) : (
          <ul className="flex flex-col gap-2">
            {generalNotes.map(({ note, thread }) => (
              <li key={`${thread.id}-${note.id}`}>
                <Card className="min-w-0 overflow-hidden bg-background shadow-none">
                  <CardHeader className="flex-row items-center gap-1.5 px-2 py-1.5">
                    <CardTitle className="min-w-0 truncate text-xs font-medium">
                      Summary note
                      {note.author?.username
                        ? ` · ${note.author.username}`
                        : ""}
                    </CardTitle>
                    {thread.resolved ? (
                      <Badge
                        variant="secondary"
                        className="ml-auto h-4 shrink-0 px-1 text-xs"
                      >
                        resolved
                      </Badge>
                    ) : (
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        className="ml-auto shrink-0"
                        onClick={() =>
                          dispatchMrLauncherAction("address-review")
                        }
                        title="Ask Cairnly to fix this review thread"
                        aria-label="Fix this review comment with Cairnly"
                      >
                        <Sparkles data-icon="inline-start" />
                      </Button>
                    )}
                  </CardHeader>
                  <CardContent className="min-w-0 px-2 pb-2 pt-0">
                    <MarkdownResponse className="mr-hub-review-comment-markdown min-w-0 text-xs">
                      {note.body}
                    </MarkdownResponse>
                  </CardContent>
                </Card>
              </li>
            ))}
          </ul>
        )}
      </ScrollArea>
    </div>
  );
}
