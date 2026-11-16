import { z } from "zod";

/** Positive feedback reason chips (thumbs-up). */
export const POSITIVE_REASONS = [
  "solved_my_task",
  "followed_my_instructions",
  "good_code_quality",
  "fast_and_efficient",
  "useful_autonomy",
  "other",
] as const;

/** Negative feedback reason chips (thumbs-down). */
export const NEGATIVE_REASONS = [
  "incorrect_or_incomplete",
  "did_not_follow_instructions",
  "off_track_wrong_scope",
  "lost_context",
  "slow_or_buggy",
  "safety_or_legal_concern",
  "inappropriate_tone",
  "not_satisfied_with_answer",
  "error",
  "other",
] as const;

const positiveReasonEnum = z.enum(POSITIVE_REASONS);
const negativeReasonEnum = z.enum(NEGATIVE_REASONS);

/**
 * Discriminated-union feedback schema keyed by `rating`.
 * - `positive` rating may only contain positive reasons.
 * - `negative` rating may only contain negative reasons.
 * - `reasons` is a non-empty array of at least one selected chip.
 * - `details` is optional, trimmed, and capped at 2000 characters.
 */
export const feedbackSchema = z.discriminatedUnion("rating", [
  z.object({
    rating: z.literal("positive"),
    reasons: z
      .array(positiveReasonEnum)
      .min(1, "Select at least one reason"),
    details: z
      .string()
      .optional()
      .transform((v) => {
        if (v === undefined) return undefined;
        const trimmed = v.trim();
        return trimmed === "" ? undefined : trimmed;
      })
      .pipe(z.string().max(2000, "Details must be 2000 characters or fewer").optional()),
  }),
  z.object({
    rating: z.literal("negative"),
    reasons: z
      .array(negativeReasonEnum)
      .min(1, "Select at least one reason"),
    details: z
      .string()
      .optional()
      .transform((v) => {
        if (v === undefined) return undefined;
        const trimmed = v.trim();
        return trimmed === "" ? undefined : trimmed;
      })
      .pipe(z.string().max(2000, "Details must be 2000 characters or fewer").optional()),
  }),
]);

export type FeedbackSchema = z.infer<typeof feedbackSchema>;
export type PositiveReason = (typeof POSITIVE_REASONS)[number];
export type NegativeReason = (typeof NEGATIVE_REASONS)[number];
