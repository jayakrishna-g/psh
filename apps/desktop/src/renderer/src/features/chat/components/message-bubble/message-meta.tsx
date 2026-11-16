import { formatTimestamp } from '@/lib/date';
import { useTimestampCopy } from '@/hooks/use-timestamp-copy';

type MessageMetaProps = {
  createdAt?: string;
};

export function MessageMeta({ createdAt }: MessageMetaProps) {
  const timestampCopy = useTimestampCopy();
  if (!createdAt) return null;

  return (
    <span className="text-xs text-muted-foreground/50 tabular-nums select-none">
      {formatTimestamp(createdAt, timestampCopy)}
    </span>
  );
}
