import { useEffect, useState } from 'react';

/**
 * Live "34m 45s" elapsed string from a unix-seconds start stamp. Ticks every
 * second while the task runs; freezes once it finishes (no more re-renders).
 */
export function useElapsed(
  startedAt: number | null,
  endedAt: number | null | undefined,
  running: boolean,
): string | null {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => window.clearInterval(id);
  }, [running]);
  if (startedAt == null) return null;
  // Running: live elapsed since start. Finished: frozen run duration
  // (ended_at − started_at). Fall back to now for shells that finished before
  // the runtime could stamp an end (e.g. started before this feature landed).
  const end = running ? now : (endedAt ?? now);
  const secs = Math.max(0, Math.floor(end - startedAt));
  return formatDuration(secs);
}

function formatDuration(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}
