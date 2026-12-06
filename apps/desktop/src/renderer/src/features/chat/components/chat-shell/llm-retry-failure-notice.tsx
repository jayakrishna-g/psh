import { CircleAlertIcon, RotateCcwIcon } from 'lucide-react';
import type { LlmRetryStatus } from 'cairnly-runtime-bindings/stream-manager';
import { Button } from '@/ui/button';
import { ComposerBanner } from '../composer-banner';

type LlmRetryFailureNoticeProps = {
  status: LlmRetryStatus | null;
  retryLabel: string;
  onRetry?: () => void;
};

/** Every retry of the model call failed: the last message leads, earlier ones below it. */
export function LlmRetryFailureNotice({
  status,
  retryLabel,
  onRetry,
}: LlmRetryFailureNoticeProps) {
  if (!status?.exhausted) return null;
  const finalMessageIndex = status.messages.length - 1;

  // Every attempt in order, the final one (why it gave up) in the foreground.
  return (
    <ComposerBanner
      variant="error"
      priority="urgent"
      icon={<CircleAlertIcon aria-hidden />}
      actions={onRetry && (
        <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5" onClick={onRetry}>
          <RotateCcwIcon className="size-3.5" aria-hidden />
          {retryLabel}
        </Button>
      )}
    >
      {status.messages.map((message, index) => (
        <div
          key={`${index}-${message}`}
          className={index === finalMessageIndex ? 'font-medium' : 'text-muted-foreground'}
        >
          {message}
        </div>
      ))}
    </ComposerBanner>
  );
}
