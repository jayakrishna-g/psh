/**
 * Starting a terminal for the diagnostics, and knowing whether it actually started.
 *
 * Kept apart from `launch.ts` for two reasons. It imports no Electron, so it can be
 * exercised for real by the test suite rather than inspected as source - and the
 * behaviour being pinned is a property of `spawn` that is invisible to source
 * reading. `spawn` does not throw when the command does not exist: it emits 'error'
 * asynchronously. So the previous fire-and-forget code reported success for a
 * terminal that was never installed, stopped the fallback loop on it, and left the
 * error event unhandled - an uncaught exception in the Electron main process, from
 * a menu item that is only ever meant to open a window.
 */

import { spawn } from 'node:child_process';

export interface TerminalCommand {
  command: string;
  args: string[];
}

export interface SpawnOutcome {
  ok: boolean;
  error?: string;
}

export interface SpawnOptions {
  cwd: string;
  /**
   * How long a process must survive to count as started. A terminal either cannot
   * be executed, refuses its arguments on the spot, or opens its window and gets
   * out of the way; the last two are told apart by the exit code, and this window
   * is what keeps a very early exit from being read before it happens.
   */
  rejectionWindowMs: number;
}

function describe(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) return String((err as { code: unknown }).code);
  return err instanceof Error ? err.message : String(err);
}

/**
 * Start one terminal and wait long enough to learn whether it took.
 *
 * A process still running at the end of the window has started: that is a terminal
 * sitting in the foreground. One that exited 0 within it has handed its window to
 * whatever owns the display - terminator and gnome-terminal both exit immediately
 * after opening a window - so that is a success too. A non-zero exit, or no process
 * at all, is a failure the caller can move past.
 */
export function spawnTerminal(
  terminal: TerminalCommand,
  options: SpawnOptions,
): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (outcome: SpawnOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const child = spawn(terminal.command, terminal.args, {
      cwd: options.cwd,
      detached: true,
      stdio: 'ignore',
      // Deliberately not windowsHide: the console window is the point of all this.
    });

    // The old code never listened for this, which is how a missing terminal both
    // reported success and crashed the main process.
    child.on('error', (err) => {
      settle({ ok: false, error: `${terminal.command}: ${describe(err)}` });
    });

    child.on('exit', (code, signal) => {
      settle(
        code === 0
          ? { ok: true }
          : { ok: false, error: `${terminal.command}: exited with code ${code ?? signal}` },
      );
    });

    const timer = setTimeout(() => {
      // Still running: it is the terminal, in the foreground. Detach it from this
      // process so quitting Cairnly does not take the diagnostics window down with it.
      child.unref();
      settle({ ok: true });
    }, options.rejectionWindowMs);
  });
}

export interface LaunchAttemptResult {
  ok: boolean;
  command?: string;
  errors: string[];
}

/**
 * Try each terminal in order until one starts.
 *
 * The order is the caller's, and every failure is collected rather than logged
 * away: the returned list is what lets the caller say which terminals were tried
 * instead of only that none worked.
 */
export async function launchInFirstTerminal(
  terminals: readonly TerminalCommand[],
  options: SpawnOptions,
): Promise<LaunchAttemptResult> {
  const errors: string[] = [];
  for (const terminal of terminals) {
    const outcome = await spawnTerminal(terminal, options);
    if (outcome.ok) return { ok: true, command: terminal.command, errors };
    errors.push(outcome.error ?? `${terminal.command}: failed to start`);
  }
  return { ok: false, errors };
}
