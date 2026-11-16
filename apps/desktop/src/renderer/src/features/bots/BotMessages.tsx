import { useTranslation } from "react-i18next";
import { Bubble, BubbleContent, BubbleGroup } from "@/ui/bubble";
import { Message, MessageContent, MessageFooter } from "@/ui/message";
import type { BotMessage } from "./api";
import { completionReplyLabel } from "./conversation-state";
import { BotMarkdown } from "./BotMarkdown";
import { Button } from "@/ui/button";
import { getElectronAPI } from "@/lib/rpc";
import { cn } from "@/lib/utils";

const openReplyUrl = (url: string) => {
  void getElectronAPI().openExternalUrl(url);
};

export function BotMessageGroup({
  messages,
  botName,
  onRetry,
  retryDisabled,
}: {
  messages: BotMessage[];
  botName: string;
  onRetry?: (message: BotMessage) => void;
  retryDisabled?: boolean;
}) {
  const { t, i18n } = useTranslation("bots");
  const last = messages[messages.length - 1];
  const align = last.is_mine ? "end" : "start";
  return (
    <Message
      align={align}
      role="article"
      aria-label={last.is_mine ? t("you") : botName}
    >
      <MessageContent className="relative">
        <BubbleGroup className="w-full gap-1.5">
          {messages.map((message) => (
            <Bubble
              key={message.id}
              variant={message.is_mine ? "tinted" : "muted"}
              align={align}
            >
              <BubbleContent
                className={cn(
                  "rounded-xl border-0 px-3 py-2 text-sm leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere]",
                  message.kind === "markdown" && !message.deleted && "w-full",
                )}
              >
                {message.deleted ? (
                  t("deleted_message")
                ) : message.kind === "markdown" ? (
                  <>
                    {message.text ? (
                      <BotMarkdown
                        text={message.text}
                        streaming={message.status === "streaming"}
                        onOpenUrl={openReplyUrl}
                      />
                    ) : message.status === "streaming" ? (
                      <span role="status" className="text-muted-foreground">
                        {t("waiting_reply")}
                      </span>
                    ) : null}
                    {message.status &&
                      ["cancelled", "interrupted", "error"].includes(
                        message.status,
                      ) && (
                        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span role="status">
                            {t(completionReplyLabel(message))}
                          </span>
                          {onRetry && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-6 px-2 text-xs"
                              disabled={retryDisabled}
                              onClick={() => onRetry(message)}
                            >
                              {t("retry_reply")}
                            </Button>
                          )}
                        </div>
                      )}
                  </>
                ) : !message.is_mine && message.kind === "text" && message.text ? (
                  <BotMarkdown
                    text={message.text}
                    onOpenUrl={openReplyUrl}
                  />
                ) : (
                  message.text ||
                  t("unsupported_message", { kind: message.kind })
                )}
              </BubbleContent>
            </Bubble>
          ))}
        </BubbleGroup>
        <MessageFooter className="pointer-events-none absolute left-0 top-full mt-0.5 text-2xs leading-4 opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100 group-data-[align=end]/message:left-auto group-data-[align=end]/message:right-0">
          {last.created_at > 0 && (
            <time dateTime={new Date(last.created_at).toISOString()}>
              {new Date(last.created_at).toLocaleTimeString(i18n.language, {
                hour: "numeric",
                minute: "2-digit",
              })}
            </time>
          )}
        </MessageFooter>
      </MessageContent>
    </Message>
  );
}
