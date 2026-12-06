import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';

export function getSystemCompactionDetails(message: Pick<StructuredMessage, 'content' | 'metadata'>): {
  label: string;
  summary: string;
} | null {
  const metadata = message.metadata ?? {};
  const metadataSummary = metadata.summary;
  const summary = typeof metadataSummary === 'string' && metadataSummary.trim()
    ? metadataSummary.trim()
    : message.content.replace(/^\[compacted\]\s*/, '').trim();
  const segmentSeq = metadata.segment_seq;
  const hasCompactionMarker =
    message.content.startsWith('[compacted]') ||
    typeof metadataSummary === 'string' ||
    typeof segmentSeq === 'number';
  if (!hasCompactionMarker) {
    return null;
  }
  const segment = typeof segmentSeq === 'number' ? ` · Segment ${String(segmentSeq)}` : '';
  const active = metadata.segment_is_active === true ? ' · Active' : '';
  return {
    label: `Conversation compacted${segment}${active}`,
    summary,
  };
}
