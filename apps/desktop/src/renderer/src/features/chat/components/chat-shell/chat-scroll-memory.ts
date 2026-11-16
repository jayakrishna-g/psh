import type { VirtualItem } from '@tanstack/react-virtual';
import type { TranscriptScrollPosition } from './transcript-scroll-controller';

/**
 * Where the reader left each chat this session. Every chat switch remounts
 * the transcript, so the position and the virtualizer's measured row sizes
 * are parked here on unmount and replayed on the next mount: sizes first (so
 * offsets mean the same thing), then the position.
 *
 * Kept in memory only. It is a convenience, not state worth persisting, and a
 * fresh app start should open chats at their latest turn.
 */
export type ChatScrollMemory = {
  position: TranscriptScrollPosition;
  /** `Virtualizer.takeSnapshot()`: measured rows, keyed by message id. */
  measurements: VirtualItem[];
};

const MAX_REMEMBERED_CHATS = 50;
const memory = new Map<string, ChatScrollMemory>();

/** Stands in for "the end" before the transcript's real height is known. */
const END_OF_TRANSCRIPT_OFFSET = 1_000_000_000;

/**
 * The virtualizer's `initialOffset`, so its very first render covers the rows
 * the reader will see instead of the top of the chat. A first visit opens at
 * the latest turn (`openingTranscriptPosition`), at or near the end.
 */
export function initialScrollOffsetFor(entry: ChatScrollMemory | null): number {
  if (!entry || entry.position.mode === 'follow') return END_OF_TRANSCRIPT_OFFSET;
  return entry.position.scrollTop;
}

export function rememberChatScroll(key: string, entry: ChatScrollMemory): void {
  memory.delete(key);
  memory.set(key, entry);
  while (memory.size > MAX_REMEMBERED_CHATS) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

export function recallChatScroll(key: string): ChatScrollMemory | null {
  return memory.get(key) ?? null;
}

export function forgetChatScroll(key: string): void {
  memory.delete(key);
}

export function clearChatScrollMemoryForTests(): void {
  memory.clear();
}
