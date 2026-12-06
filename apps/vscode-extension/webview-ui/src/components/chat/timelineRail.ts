import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';

export type MessageTimelineEntry = {
  messageIndex: number;
  messageId: string;
  preview: string;
  createdAt: string | null;
};

const MAX_PREVIEW_LENGTH = 140;

export function previewMessageLine(content: string): string {
  if (!content) return '';
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return trimmed.length > MAX_PREVIEW_LENGTH
      ? `${trimmed.slice(0, MAX_PREVIEW_LENGTH - 1)}...`
      : trimmed;
  }
  return '';
}

export function buildMessageTimelineEntries(
  messages: readonly StructuredMessage[],
): MessageTimelineEntry[] {
  const entries: MessageTimelineEntry[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    entries.push({
      messageIndex: index,
      messageId: message.messageId ?? message.id,
      preview: previewMessageLine(message.content),
      createdAt: message.createdAt ?? null,
    });
  }
  return entries;
}
