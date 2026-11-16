import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';

/** Idle monitors deliberately unref their process and pipes. A test awaiting
 * close needs its own referenced deadline, as Electron's host normally has.
 */
export async function waitForChildClose(child: ChildProcess): Promise<unknown[]> {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 5_000);
  try {
    return await once(child, 'close', { signal: controller.signal });
  } finally {
    clearTimeout(deadline);
  }
}
