/**
 * Per-chat output meters for the Working… line (see lib/turn-output.ts).
 *
 * Fed every stream state the manager emits, before the renderer coalesces
 * them into frames: a turn's last usage report often lands in the same frame
 * as its end, when the streaming message is already gone, so only the
 * per-event view can pair each report with the characters its request
 * streamed. A meter changes at turn starts, reports and re-anchors, so its
 * subscribers wake a few times per model request, never per token.
 */

import { useCallback, useSyncExternalStore } from 'react';
import { EMPTY_STREAM_STATE, type ChatStreamState } from 'cairnly-runtime-bindings/stream-manager';
import {
  UNCALIBRATED,
  advanceTurnOutputMeter,
  startTurnOutputMeter,
  streamedOutputChars,
  type OutputCalibration,
  type TurnOutputMeter,
} from '@/features/chat/lib/turn-output';
import { chatStreamKey, isStreamStateWorking } from './chat-stream-store';

type Listener = () => void;

export class TurnOutputMeters {
  private readonly meters = new Map<string, TurnOutputMeter>();
  /** Chats whose meter follows a turn in progress. */
  private readonly metering = new Set<string>();
  private readonly listeners = new Map<string, Set<Listener>>();

  observe(workspaceId: string, chatId: string, state: ChatStreamState): void {
    const key = chatStreamKey(workspaceId, chatId);
    if (state === EMPTY_STREAM_STATE) {
      this.forget(key);
      return;
    }
    if (!isStreamStateWorking(state)) {
      // The meter stays for its calibration; the next turn restarts it.
      if (this.metering.delete(key)) this.notify(key);
      return;
    }
    // Usage accumulates on the chat summary; until it's loaded, the turn's
    // reports have nowhere to land, so metering starts once it is. A chat
    // that has never been billed counts from zero.
    if (!state.chat) return;
    const reported = state.chat.cumulative_usage?.output_tokens ?? 0;
    const messageId = state.streamingMessageId ?? null;
    const message = messageId ? state.messages.find((entry) => entry.id === messageId) : undefined;
    const observed = { reported, chars: streamedOutputChars(message?.contentParts), messageId };
    const meter = this.meters.get(key);
    if (meter && this.metering.has(key)) {
      this.set(key, advanceTurnOutputMeter(meter, observed));
      return;
    }
    this.metering.add(key);
    this.set(key, startTurnOutputMeter(observed, meter?.calibration));
  }

  /** The meter of the chat's turn in progress, or null between turns. */
  get(key: string): TurnOutputMeter | null {
    return this.metering.has(key) ? this.meters.get(key) ?? null : null;
  }

  /** What the chat has measured so far, kept between turns. */
  calibration(key: string): OutputCalibration {
    return this.meters.get(key)?.calibration ?? UNCALIBRATED;
  }

  subscribe(key: string, listener: Listener): () => void {
    const listeners = this.listeners.get(key) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }

  forget(key: string): void {
    this.metering.delete(key);
    if (this.meters.delete(key)) this.notify(key);
  }

  reset(): void {
    const keys = [...this.meters.keys()];
    this.meters.clear();
    this.metering.clear();
    for (const key of keys) this.notify(key);
  }

  private set(key: string, meter: TurnOutputMeter): void {
    if (this.meters.get(key) === meter) return;
    this.meters.set(key, meter);
    this.notify(key);
  }

  private notify(key: string): void {
    for (const listener of this.listeners.get(key) ?? []) listener();
  }
}

export const turnOutputMeters = new TurnOutputMeters();

/** The meter of the chat's turn in progress, or null between turns. */
export function useTurnOutputMeter(workspaceId: string | null, chatId: string | null): TurnOutputMeter | null {
  const key = workspaceId && chatId ? chatStreamKey(workspaceId, chatId) : null;
  const subscribe = useCallback(
    (listener: Listener) => (key ? turnOutputMeters.subscribe(key, listener) : () => {}),
    [key],
  );
  const getSnapshot = useCallback(() => (key ? turnOutputMeters.get(key) : null), [key]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
