import React from 'react';

import { cn } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import type { MessageTimelineEntry } from './timelineRail';

type MessageTimelineRailProps = {
  entries: readonly MessageTimelineEntry[];
  activeMessageIndex: number | null;
  onJump: (entry: MessageTimelineEntry) => void;
};

function formatCreatedAt(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return null;
  return date.toLocaleString();
}

export const MessageTimelineRail = React.memo(function MessageTimelineRail({
  entries,
  activeMessageIndex,
  onJump,
}: MessageTimelineRailProps) {
  if (entries.length === 0) return null;

  return (
    <TooltipProvider delayDuration={250}>
      <nav
        className="pointer-events-none absolute inset-y-0 left-0 z-[4] hidden w-6 flex-col items-center pt-5 sm:flex"
        aria-label="Jump to your previous messages"
      >
        <div className="pointer-events-auto flex h-full flex-col items-center gap-1.5 overflow-y-auto py-2">
          {entries.map((entry) => {
            const isActive = entry.messageIndex === activeMessageIndex;
            const label = entry.preview || 'User message';
            const createdAt = formatCreatedAt(entry.createdAt);
            return (
              <Tooltip key={entry.messageId}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className={cn(
                      'group/timeline-dot flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border-0 bg-transparent p-0 transition-colors',
                      'focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                    )}
                    aria-label={label}
                    aria-current={isActive ? 'true' : undefined}
                    onClick={() => onJump(entry)}
                  >
                    <span
                      className={cn(
                        'h-1.5 w-1.5 rounded-full transition-colors',
                        isActive
                          ? 'bg-foreground/65'
                          : 'bg-muted-foreground/25 group-hover/timeline-dot:bg-muted-foreground/55',
                      )}
                    />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right" className="max-w-xs px-2 py-1 text-[11px] leading-snug">
                  <div className="grid gap-0.5">
                    <span className="line-clamp-3 whitespace-pre-wrap">{label}</span>
                    {createdAt && (
                      <span className="text-[10px] text-muted-foreground">{createdAt}</span>
                    )}
                  </div>
                </TooltipContent>
              </Tooltip>
            );
          })}
        </div>
      </nav>
    </TooltipProvider>
  );
});
