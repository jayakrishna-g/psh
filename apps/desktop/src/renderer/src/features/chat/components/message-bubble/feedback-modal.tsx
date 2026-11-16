import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { PlusIcon } from "lucide-react";
import { Button } from "@/ui/button";
import { Textarea } from "@/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/ui/dialog";
import { notify } from "@/features/notifications/notification-toast";
import {
  feedbackSchema,
  POSITIVE_REASONS,
  NEGATIVE_REASONS,
} from "./feedback-schema";
import { settle } from "@/lib/settle";

type FeedbackRating = "positive" | "negative";

type FeedbackModalProps = {
  open: boolean;
  rating: FeedbackRating;
  onOpenChange: (open: boolean) => void;
  onSubmit: (data: {
    rating: FeedbackRating;
    reasons: string[];
    details?: string;
  }) => Promise<void>;
};

type ReasonChip = {
  value: string;
  labelKey: string;
};

function getReasonChips(rating: FeedbackRating): ReasonChip[] {
  if (rating === "positive") {
    return POSITIVE_REASONS.map((r) => ({
      value: r,
      labelKey: `message_feedback_reason_${r}`,
    }));
  }
  return NEGATIVE_REASONS.map((r) => ({
    value: r,
    labelKey: `message_feedback_reason_${r}`,
  }));
}

export function FeedbackModal({
  open,
  rating,
  onOpenChange,
  onSubmit,
}: FeedbackModalProps) {
  const { t } = useTranslation("chat");
  const chips = getReasonChips(rating);

  const [selectedReasons, setSelectedReasons] = useState<Set<string>>(
    new Set(),
  );
  const [details, setDetails] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  // Reset state when modal opens or rating changes
  useEffect(() => {
    if (open) {
      setSelectedReasons(new Set());
      setDetails("");
      setSubmitting(false);
      setSubmitError(null);
      setValidationError(null);
    }
  }, [open, rating]);

  const toggleReason = (value: string) => {
    setSelectedReasons((prev) => {
      const next = new Set(prev);
      if (next.has(value)) {
        next.delete(value);
      } else {
        next.add(value);
      }
      return next;
    });
    // Clear validation error when user interacts
    setValidationError(null);
    setSubmitError(null);
  };

  const isSubmitDisabled = selectedReasons.size === 0 || submitting;

  const submitFeedback = async (reasonsArray: string[], detailsValue: string | undefined) => {
    setValidationError(null);
    setSubmitting(true);
    setSubmitError(null);

    const settled = await settle(async () => {
      await onSubmit({
        rating,
        reasons: reasonsArray,
        details: detailsValue,
      });
      onOpenChange(false);
      notify.success(t("message_feedback_submitted"));
    });
    if (!settled.ok) {
      setSubmitError(t("message_feedback_submit_error"));
    }
    setSubmitting(false);
  };

  const handleSubmit = async () => {
    const reasonsArray = Array.from(selectedReasons);
    const result = feedbackSchema.safeParse({
      rating,
      reasons: reasonsArray,
      details: details || undefined,
    });

    if (!result.success) {
      const fieldErrors = result.error.flatten().fieldErrors;
      const msg =
        fieldErrors.reasons?.[0] ??
        fieldErrors.details?.[0] ??
        "Please fix the errors above.";
      setValidationError(msg);
      return;
    }

    await submitFeedback(result.data.reasons, result.data.details);
  };

  const handleSkip = async () => {
    await submitFeedback([], undefined);
  };

  const handleClose = () => {
    if (!submitting) {
      onOpenChange(false);
    }
  };

  const titleId = "feedback-modal-title";
  const descriptionId = "feedback-modal-description";

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent
        className="max-w-[720px] sm:rounded-xl"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
      >
        <DialogHeader className="text-left space-y-1">
          <DialogTitle id={titleId} className="text-lg font-semibold">
            {t("message_feedback_share_title")}
          </DialogTitle>
          <DialogDescription id={descriptionId} className="text-sm">
            {t("message_feedback_share_description")}
          </DialogDescription>
        </DialogHeader>

        {/* Reason chips */}
        <div className="flex flex-wrap gap-2 py-2" role="group" aria-label={t("message_feedback_reasons_label")}>
          {chips.map((chip) => {
            const isSelected = selectedReasons.has(chip.value);
            return (
              <button
                key={chip.value}
                type="button"
                role="checkbox"
                aria-checked={isSelected}
                onClick={() => toggleReason(chip.value)}
                disabled={submitting}
                className={[
                  "inline-flex items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-sm font-medium transition-all",
                  "focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                  "disabled:pointer-events-none disabled:opacity-50",
                  isSelected
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-border bg-background text-foreground hover:bg-hover hover:text-foreground",
                ].join(" ")}
              >
                <PlusIcon className="h-3.5 w-3.5 shrink-0" />
                {t(chip.labelKey)}
              </button>
            );
          })}
        </div>

        {/* Details textarea */}
        <div className="space-y-1.5">
          <label
            htmlFor="feedback-details"
            className="sr-only"
          >
            {t("message_feedback_details_label")}
          </label>
          <Textarea
            id="feedback-details"
            value={details}
            onChange={(e) => {
              setDetails(e.target.value);
              setValidationError(null);
              setSubmitError(null);
            }}
            placeholder={t("message_feedback_details_label")}
            maxLength={2000}
            className="min-h-[140px] resize-y"
            disabled={submitting}
            aria-describedby={
              validationError ? "feedback-validation-error" : undefined
            }
            aria-invalid={Boolean(validationError)}
          />
          <p className="text-xs text-muted-foreground text-right">
            {details.length}/2000
          </p>
        </div>

        {/* Privacy notice */}
        <p className="text-xs text-muted-foreground">
          {t("message_feedback_privacy_notice")}
        </p>

        {/* Validation error */}
        {validationError && (
          <p
            id="feedback-validation-error"
            role="alert"
            className="text-sm text-destructive"
          >
            {validationError}
          </p>
        )}

        {/* Submit error */}
        {submitError && (
          <p
            role="alert"
            className="text-sm text-destructive"
          >
            {submitError}
          </p>
        )}

        <DialogFooter className="sm:justify-start gap-2">
          <Button
            type="button"
            variant="ghost"
            onClick={handleClose}
            disabled={submitting}
          >
            {t("cancel")}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={handleSkip}
            disabled={submitting}
          >
            {t("message_feedback_skip")}
          </Button>
          <Button
            type="button"
            onClick={handleSubmit}
            disabled={isSubmitDisabled}
            className="flex-1"
          >
            {submitting ? t("message_feedback_submitting") : t("send_feedback")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
