/**
 * Output accounting for the Working… line above the composer: how many
 * output tokens the turn has produced.
 *
 * The provider counts output tokens once per finished model request (the
 * `usage` event). In between, only the streamed characters are known, so
 * the request in flight is estimated from them — at this chat's own
 * characters per token, measured on the requests it has finished, rather
 * than a fixed guess that is far off for Chinese text or code.
 */

import type { ContentPart } from 'cairnly-runtime-bindings/structured';

/** Characters per token before a chat has measured its own: English prose. */
export const DEFAULT_CHARS_PER_TOKEN = 4;

/**
 * A finished request calibrates only when it streamed enough to measure (a
 * request's fixed overhead, such as a tool call's name, swamps a short one)
 * and its ratio is one real output can have. Reasoning a provider bills but
 * hides or summarizes shows up as implausibly few characters per token.
 */
const MIN_CALIBRATION_CHARS = 400;
const MIN_CHARS_PER_TOKEN = 0.5;
const MAX_CHARS_PER_TOKEN = 8;

/** Characters of model output streamed into a message: text, reasoning, tool arguments. */
export function streamedOutputChars(parts: readonly ContentPart[] | undefined): number {
  if (!parts) return 0;
  let chars = 0;
  for (const part of parts) {
    if (part.type === 'text' || part.type === 'reasoning') chars += part.content.length;
    else if (part.type === 'tool_call') chars += part.args?.length ?? 0;
  }
  return chars;
}

// ── Calibration ──────────────────────────────────────────────────────────────

/** Streamed characters and the provider's count, summed over measured requests. */
export type OutputCalibration = { chars: number; tokens: number };

export const UNCALIBRATED: OutputCalibration = Object.freeze({ chars: 0, tokens: 0 });

/** Fold in one finished request, unless it can't be measured (see above). */
export function calibrate(calibration: OutputCalibration, chars: number, tokens: number): OutputCalibration {
  if (chars < MIN_CALIBRATION_CHARS || tokens <= 0) return calibration;
  const ratio = chars / tokens;
  if (ratio < MIN_CHARS_PER_TOKEN || ratio > MAX_CHARS_PER_TOKEN) return calibration;
  return { chars: calibration.chars + chars, tokens: calibration.tokens + tokens };
}

export function isCalibrated(calibration: OutputCalibration): boolean {
  return calibration.tokens > 0;
}

export function charsPerToken(calibration: OutputCalibration): number {
  return isCalibrated(calibration) ? calibration.chars / calibration.tokens : DEFAULT_CHARS_PER_TOKEN;
}

// ── Turn meter ───────────────────────────────────────────────────────────────

/**
 * A chat's output accounting through its current turn. Advanced on every
 * stream update (state/turn-output-meters.ts), so each usage report is
 * paired with exactly the characters its request streamed.
 */
export type TurnOutputMeter = {
  /** The chat's cumulative output tokens when the turn began. */
  base: number;
  /** Its cumulative output tokens at the latest usage report. */
  reported: number;
  /** The streaming message's output characters at that report. */
  chars: number;
  /** The message those characters were counted in. */
  messageId: string | null;
  /**
   * Whether what streamed since the report can be paired with the next one:
   * the reply wasn't rewritten below it or moved to another message since.
   */
  measurable: boolean;
  /** Kept across turns: a chat's model and language rarely change. */
  calibration: OutputCalibration;
};

export type TurnOutputObservation = {
  /** The chat's cumulative output tokens. */
  reported: number;
  /** The streaming message's output characters. */
  chars: number;
  messageId: string | null;
};

export function startTurnOutputMeter(
  observed: TurnOutputObservation,
  calibration: OutputCalibration = UNCALIBRATED,
): TurnOutputMeter {
  return { base: observed.reported, ...observed, measurable: true, calibration };
}

/**
 * Follow the turn through one stream update. Returns `meter` itself when
 * nothing it tracks changed.
 *
 * A usage report closes the request that streamed since the last one: the
 * pair calibrates the chat, and the live estimate restarts from the report.
 * A retry rewinds only the request in flight, so the anchor still holds. A
 * reply that moved to another message (a committed id, a compaction)
 * continues from that message's current text; one rewritten to less than
 * was reported keeps its anchor, so the estimate holds at zero. Neither
 * can be paired with the next report, so neither calibrates.
 */
export function advanceTurnOutputMeter(
  meter: TurnOutputMeter,
  observed: TurnOutputObservation,
): TurnOutputMeter {
  const { reported, chars, messageId } = observed;
  if (reported !== meter.reported) {
    const paired = meter.measurable
      && messageId === meter.messageId
      && chars >= meter.chars
      && reported > meter.reported;
    const calibration = paired
      ? calibrate(meter.calibration, chars - meter.chars, reported - meter.reported)
      : meter.calibration;
    return { ...meter, reported, chars, messageId, measurable: true, calibration };
  }
  if (messageId !== meter.messageId) return { ...meter, chars, messageId, measurable: false };
  if (chars < meter.chars && meter.measurable) return { ...meter, measurable: false };
  return meter;
}

/**
 * The turn's output tokens: the provider's count for its finished requests,
 * plus an estimate for the one streaming now (`estimated` when there is one).
 * `messageId` and `chars` describe the streaming message as rendered.
 */
export function turnOutputTokens(
  meter: TurnOutputMeter,
  messageId: string | null,
  chars: number,
): { tokens: number; estimated: boolean } {
  const reported = Math.max(0, meter.reported - meter.base);
  const unreported = messageId === meter.messageId ? Math.max(0, chars - meter.chars) : 0;
  const estimate = Math.round(unreported / charsPerToken(meter.calibration));
  return { tokens: reported + estimate, estimated: estimate > 0 };
}
