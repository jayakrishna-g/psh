import log from 'electron-log/main.js';
import type { Logger } from 'electron-updater';

/** electron-updater's own messages that repeat a line our event handlers write. */
const REPEATED_INFO = /^(?:Checking for update$|Update for version .* is not available)/;
/** electron-updater echoes every `error` event as `Error: <stack>`; our handler logs it with context. */
const REPEATED_ERROR = /^Error: /;

/**
 * electron-updater's logger, tagged `[updater]` like the rest of the updater's
 * lines. Its duplicates of our own lines go to debug, so one failed check is
 * one error line rather than three.
 */
export const updaterLibraryLogger: Logger = {
  info: (message?: unknown) => {
    const write = REPEATED_INFO.test(String(message)) ? log.debug : log.info;
    write('[updater]', message);
  },
  warn: (message?: unknown) => log.warn('[updater]', message),
  error: (message?: unknown) => {
    const write = REPEATED_ERROR.test(String(message)) ? log.debug : log.error;
    write('[updater]', message);
  },
  debug: (message: string) => log.debug('[updater]', message),
};
