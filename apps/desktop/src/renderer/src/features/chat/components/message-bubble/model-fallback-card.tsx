// React in scope: CI runs this card's tests from the repo root, where tsx uses
// the classic JSX transform (see composer-banner.tsx).
import React from 'react';
import { ArrowRightLeft } from 'lucide-react';
import { ComposerBanner } from '../composer-banner';

/** The model is failing and the turn switches to its fallback after a short countdown. */
export function ModelFallbackCard({ message, seconds, onStop }: { message: string; seconds: number; onStop?: () => void }) {
  const remaining = Math.min(5, Math.max(0, seconds));
  const elapsed = 5 - remaining;
  return (
    <ComposerBanner
      priority="activity"
      icon={<ArrowRightLeft aria-hidden />}
      actions={<>
        <span aria-hidden="true" className="text-xs tabular-nums text-muted-foreground">{Math.ceil(remaining)}s</span>
        {onStop && <button type="button" autoFocus onClick={onStop} className="rounded-md border border-border px-2 py-0.5 text-xs hover:bg-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">Stop</button>}
      </>}
      footer={(
        <div role="progressbar" aria-label="Time until model switch" aria-valuemin={0} aria-valuemax={5} aria-valuenow={elapsed}
          className="h-0.5 overflow-hidden bg-foreground/5">
          <div className="h-full origin-left bg-foreground/35 transition-transform duration-1000 ease-linear motion-reduce:transition-none"
            style={{ transform: `scaleX(${elapsed / 5})` }} />
        </div>
      )}
    >
      {message}
    </ComposerBanner>
  );
}
