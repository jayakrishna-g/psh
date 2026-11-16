/**
 * main.log lines for local Runtime startup. While the daemon starts, the
 * Runtime CLI polls about once a second and reports the same phase each time;
 * this keeps one line per change instead of one per poll. setup.ndjson still
 * receives every event.
 */

type RuntimeSetupEvent = {
  phase: string;
  message: string;
  detail?: Record<string, unknown>;
};

export type RuntimeSetupLogLine = (event: RuntimeSetupEvent, generation: number) => string | null;

export function createRuntimeSetupLogLine(): RuntimeSetupLogLine {
  let lastGeneration: number | null = null;
  let lastKey: string | null = null;

  return (event, generation) => {
    const startup = event.detail?.startup as { phase?: unknown; delayed?: unknown } | undefined;
    const startupPhase = typeof startup?.phase === 'string' ? startup.phase : null;
    const delayed = startup?.delayed === true;
    const key = [event.phase, startupPhase, delayed, event.message].join('\u0000');
    const firstOfRun = generation !== lastGeneration;
    if (!firstOfRun && key === lastKey) return null;
    lastGeneration = generation;
    lastKey = key;

    const phase = startupPhase ? `${event.phase}/${startupPhase}` : event.phase;
    const line = `[runtime-setup] ${phase}${delayed ? ' (delayed)' : ''}: ${event.message}`;
    // The detail (command, versions, URL) is the same for the whole run: log it
    // where it explains something, at the start and when the run ends.
    const withDetail = firstOfRun || event.phase === 'ready' || event.phase === 'failed';
    if (!withDetail || !event.detail) return line;
    const { startup: _startup, ...detail } = event.detail;
    return Object.keys(detail).length > 0 ? `${line} ${JSON.stringify(detail)}` : line;
  };
}
