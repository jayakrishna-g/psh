/**
 * Which renderer console messages main.log gets, and how often. Plain Node so
 * tests can drive it without Electron; `logging.ts` wires it to a window.
 */

/**
 * electron-log's renderer console transport prints `HH:MM:SS.mmm[ (scope)] › text`
 * (its default format). A line like that is either a renderer `log.*` call,
 * which electron-log already sends to main.log over IPC, or a main-process
 * entry electron-log echoes into the DevTools console in development. Copying
 * such a line into main.log again duplicates it, and for the echo it loops: the
 * copy is echoed back, copied again, forever.
 */
const ELECTRON_LOG_CONSOLE_LINE = /^\d{2}:\d{2}:\d{2}\.\d{3}(?: \([^)]*\))? *› /;

export function isElectronLogConsoleLine(message: string): boolean {
  return ELECTRON_LOG_CONSOLE_LINE.test(message);
}

const MESSAGE_MAX_CHARS = 2_000;
const WINDOW_MS = 10_000;
/** A renderer warning in a render loop must not fill the disk: at most this many lines per window. */
const MAX_LINES_PER_WINDOW = 100;

export type RendererConsoleWrite = (level: 'warn' | 'error', ...parts: string[]) => void;

/** The fields of Electron's `console-message` event that the forwarder reads. */
export type RendererConsoleMessage = {
  level: 'debug' | 'info' | 'warning' | 'error';
  message: string;
  lineNumber: number;
  sourceId: string;
};

/**
 * Returns a `console-message` handler that copies warnings and errors to
 * `write`. Identical messages in a burst are written once with a repeat
 * count, and past the per-window limit the rest are counted, not written.
 */
export function createRendererConsoleForwarder(
  write: RendererConsoleWrite,
  now: () => number = Date.now,
): (entry: RendererConsoleMessage) => void {
  let previous: { key: string; at: number; repeats: number } | null = null;
  let window = { startedAt: Number.NEGATIVE_INFINITY, written: 0, dropped: 0 };

  const flushRepeats = () => {
    if (previous && previous.repeats > 0) {
      write('warn', `previous message repeated ${previous.repeats} more time(s)`);
    }
  };

  return ({ level, message, lineNumber, sourceId }) => {
    if ((level !== 'warning' && level !== 'error') || isElectronLogConsoleLine(message)) return;
    const text = message.length > MESSAGE_MAX_CHARS
      ? `${message.slice(0, MESSAGE_MAX_CHARS)}… (${message.length} chars)`
      : message;
    const key = `${level}:${text}`;
    const at = now();
    if (previous && previous.key === key && at - previous.at < WINDOW_MS) {
      previous.repeats += 1;
      previous.at = at;
      return;
    }
    if (at - window.startedAt >= WINDOW_MS) {
      if (window.dropped > 0) write('warn', `${window.dropped} more renderer message(s) were not logged`);
      window = { startedAt: at, written: 0, dropped: 0 };
    }
    if (window.written >= MAX_LINES_PER_WINDOW) {
      window.dropped += 1;
      return;
    }
    window.written += 1;
    flushRepeats();
    previous = { key, at, repeats: 0 };
    const source = sourceId ? `${sourceId.replace(/^.*\//, '').replace(/\?.*$/, '')}:${lineNumber}` : null;
    const severity = level === 'error' ? 'error' : 'warn';
    if (source) write(severity, text, `(${source})`);
    else write(severity, text);
  };
}
