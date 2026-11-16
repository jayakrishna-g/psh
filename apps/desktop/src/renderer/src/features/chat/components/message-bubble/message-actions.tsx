import { useState, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { captureAnalytics } from "@/lib/analytics";
import { runtimeJson } from "zod-runtime-bindings/api";
import {
  CheckIcon,
  CopyIcon,
  SplitIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
} from "lucide-react";
import { Button } from "@/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/ui/tooltip";
import { FeedbackModal } from "./feedback-modal";
import type { StructuredMessage } from "zod-runtime-bindings/structured";
import { settle } from "@/lib/settle";

type FeedbackRating = "positive" | "negative";

type MessageActionsProps = {
  isAssistant: boolean;
  message: StructuredMessage;
  textContent: string;
  chatId?: string;
  workspaceId?: string;
  runtimeUrl?: string;
  onCopy?: (text: string) => void;
  onStartEdit?: () => void;
  onFork?: (messageId: string) => void;
};

export function MessageActions({
  isAssistant,
  message,
  textContent,
  chatId,
  workspaceId,
  runtimeUrl,
  onCopy,
  onFork,
}: MessageActionsProps) {
  const { t } = useTranslation("chat");
  const [copied, setCopied] = useState(false);
  const [feedback, setFeedback] = useState<"up" | "down" | null>(
    message.feedback?.rating ?? null,
  );
  const [feedbackModalOpen, setFeedbackModalOpen] = useState(false);
  const [feedbackRating, setFeedbackRating] = useState<FeedbackRating>("negative");
  const messageId = message.messageId ?? message.id;

  const handleCopy = useCallback(() => {
    onCopy?.(textContent || message.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [onCopy, textContent, message.content]);

  const openFeedbackModal = useCallback(
    (rating: FeedbackRating) => {
      setFeedbackRating(rating);
      setFeedbackModalOpen(true);
    },
    [],
  );

  const handleFeedbackSubmit = useCallback(
    async (data: {
      rating: FeedbackRating;
      reasons: string[];
      details?: string;
    }) => {
      const apiRating = data.rating === "positive" ? "up" : "down";
      const previousFeedback = feedback;
      setFeedback(apiRating);

      const feedbackPayload = {
        rating: apiRating,
        reasons: data.reasons,
        // Not data.details: the free-text comment is user content and stays
        // out of analytics (zero data retention); it goes to the runtime only.
        chat_id: chatId,
        message_id: messageId,
        parent_message_id: message.parentMessageId,
        message_role: message.role,
        model_name: message.modelName,
        variant_count: message.variantCount,
        variant_position: message.variantPosition,
        content_length: (textContent || message.content || "").length,
        content_part_types: message.contentParts?.map((part) => part.type),
        feedback_source: "message_actions",
        surface: "desktop",
      };

      const sent = await settle(async () => {
        if (runtimeUrl && workspaceId && chatId && messageId) {
          const path = `/api/workspaces/${encodeURIComponent(workspaceId)}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/feedback`;
          await runtimeJson(runtimeUrl, path, {
            method: "POST",
            body: {
              rating: apiRating,
              reason: data.reasons[0],
              reasons: data.reasons,
              original_feedback: data.details,
              surface: "desktop",
              feedback_source: "message_actions",
              metadata: {
                parent_message_id: message.parentMessageId,
                message_role: message.role,
                variant_count: message.variantCount,
                variant_position: message.variantPosition,
                content_length: (textContent || message.content || "").length,
                content_part_types: message.contentParts?.map((part) => part.type),
              },
            },
          });
        }

        captureAnalytics("conversation_message_feedback", feedbackPayload);
      });
      if (!sent.ok) {
        setFeedback(previousFeedback);
        throw sent.error;
      }
    },
    [chatId, feedback, message, messageId, runtimeUrl, textContent, workspaceId],
  );

  return (
    <div className="flex items-center gap-0.5">
      {isAssistant && (
        <>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 w-6 p-0 hover:bg-hover rounded-md [&_svg]:size-3.5"
                  onClick={() => openFeedbackModal("positive")}
                  aria-label={t("message_feedback_up")}
                />
              }
            >
              <ThumbsUpIcon
                className={
                  feedback === "up"
                    ? "h-2.5 w-2.5 text-primary"
                    : "h-2.5 w-2.5 text-muted-foreground"
                }
              />
            </TooltipTrigger>
            <TooltipContent side="bottom" className="text-xs">
              {t("message_feedback_up")}
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 w-6 p-0 hover:bg-hover rounded-md [&_svg]:size-3.5"
                  onClick={() => openFeedbackModal("negative")}
                  aria-label={t("message_feedback_down")}
                />
              }
            >
              <ThumbsDownIcon
                className={
                  feedback === "down"
                    ? "h-2.5 w-2.5 text-destructive"
                    : "h-2.5 w-2.5 text-muted-foreground"
                }
              />
            </TooltipTrigger>
            <TooltipContent side="bottom" className="text-xs">
              {t("message_feedback_down")}
            </TooltipContent>
          </Tooltip>

          <FeedbackModal
            open={feedbackModalOpen}
            rating={feedbackRating}
            onOpenChange={setFeedbackModalOpen}
            onSubmit={handleFeedbackSubmit}
          />
        </>
      )}

      {/* Copy */}
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="h-6 w-6 p-0 hover:bg-hover rounded-md [&_svg]:size-3.5"
              onClick={handleCopy}
              aria-label={t("copy_message")}
            />
          }
        >
          {copied ? (
            <CheckIcon className="h-2.5 w-2.5 text-success" />
          ) : (
            <CopyIcon className="h-2.5 w-2.5 text-muted-foreground" />
          )}
        </TooltipTrigger>
        <TooltipContent side="bottom" className="text-xs">
          {copied ? t("copied") : t("copy")}
        </TooltipContent>
      </Tooltip>

      {/* Fork */}
      {onFork && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="sm"
                className="h-6 w-6 p-0 hover:bg-hover rounded-md [&_svg]:size-3.5"
                onClick={() => onFork(messageId)}
                aria-label={t("split_chat")}
              />
            }
          >
            <SplitIcon className="h-2.5 w-2.5 rotate-180 text-muted-foreground" />
          </TooltipTrigger>
          <TooltipContent side="bottom" className="text-xs">
            {t("split_chat_here")}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}
