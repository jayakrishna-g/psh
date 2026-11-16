import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/ui/button';
import { desktopStreamManager } from '@/lib/desktop-stream-manager';

/** A clock that ticks once a second only while ``active``. */
export function useTickingNow(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** When this card first saw its work running live; null otherwise. */
export function useLiveSince(live: boolean): [number | null] {
  const [since, setSince] = useState<number | null>(live ? Date.now() : null);
  useEffect(() => {
    setSince(current => live ? current ?? Date.now() : null);
  }, [live]);
  return [since];
}

/** The empty `data-<kind>-background-<part>` attribute tests and styles find these by. */
function backgroundDataAttribute(kind: 'execute' | 'subagent', part: 'control' | 'countdown') {
  return { [`data-${kind}-background-${part}`]: '' };
}

/**
 * Asks the Runtime to move foreground work (a command, a subagent) to the
 * background, one request at a time: whether one is on its way, whether the
 * Runtime moved it, and whether it could not.
 */
export function useBackgroundRequest(workspaceId: string, runtimeUrl: string | null | undefined, chatId: string | null | undefined) {
  const [sending, setSending] = useState(false);
  const [requested, setRequested] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = async (id: string) => {
    if (!runtimeUrl || !chatId || sending) return;
    setSending(true);
    setFailed(false);
    let moved = false;
    try {
      moved = await desktopStreamManager.backgroundForeground({ workspaceId, runtimeUrl, chatId }, id);
    } catch {
      moved = false;
    }
    setSending(false);
    setRequested(moved);
    setFailed(!moved);
  };
  return { request, sending, requested, failed };
}

/**
 * "Send to background" for work its tool call is still waiting for (a
 * command or a subagent). The countdown to the automatic handoff rides
 * inside the button so a narrow pane keeps room for the row; the full
 * sentence is its title.
 */
export function SendToBackgroundButton({
  kind,
  countdown,
  tooltip,
  disabled,
  onClick,
}: {
  kind: 'execute' | 'subagent';
  countdown: number | null;
  tooltip: string;
  disabled: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation('chat');
  const due = countdown != null ? t('execute_background_in', { time: `${countdown}s` }) : null;
  return (
    <div className="flex shrink-0 items-center" {...backgroundDataAttribute(kind, 'control')}>
      <Button variant="outline" size="xs" className="shrink-0 gap-1.5 font-normal"
        title={due ?? tooltip}
        aria-label={due ? `${t('execute_background')}. ${due}` : t('execute_background')}
        disabled={disabled} onClick={onClick}>
        {t('execute_background')}
        {countdown != null && (
          <span aria-hidden className="tabular-nums text-muted-foreground"
            {...backgroundDataAttribute(kind, 'countdown')}>
            {`${countdown}s`}
          </span>
        )}
      </Button>
    </div>
  );
}
