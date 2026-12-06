/**
 * Opening a terminal for the diagnostics, and knowing whether it opened.
 *
 * These run real processes - a missing command, one that exits non-zero at once,
 * one that stays in the foreground - because the bug being pinned is a property of
 * `spawn` itself, not of any mock: `spawn` does not throw when the command is
 * missing, it emits 'error' asynchronously. Fire-and-forget code therefore reported
 * success for a terminal that was never installed, and left that error event
 * unhandled, which is an uncaught exception in the main process.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { launchInFirstTerminal, spawnTerminal } from '../src/main/diagnostics/terminal-launch.ts';

const cwd = process.cwd();
// Short enough to keep the suite quick; long enough that a process which has only
// just started has not been mistaken for one that refused its arguments.
const rejectionWindowMs = 250;

test('a command that is not installed is a failure, not a success', async () => {
  const attempt = await spawnTerminal(
    { command: 'cairnly-does-not-exist-xyz', args: ['--nope'] },
    { cwd, rejectionWindowMs },
  );

  assert.equal(attempt.ok, false, 'a missing terminal must not be reported as started');
  assert.match(attempt.error ?? '', /ENOENT/);
});

test('a terminal that refuses its arguments at once is a failure', async () => {
  // `false` is the shape of the real case: terminator handed `-e bash <script>`
  // direct exits 2 immediately, without ever opening a window.
  const attempt = await spawnTerminal({ command: 'false', args: [] }, { cwd, rejectionWindowMs });

  assert.equal(attempt.ok, false);
  assert.match(attempt.error ?? '', /exited with code 1/);
});

test('a terminal that starts and stays up is a success', async () => {
  const attempt = await spawnTerminal({ command: 'sleep', args: ['2'] }, { cwd, rejectionWindowMs });

  assert.equal(attempt.ok, true, 'a foreground process that keeps running has started');
});

test('a terminal that forks its window and exits zero is a success', async () => {
  // terminator and gnome-terminal both do this: the process that opened the window
  // exits 0 within a few hundred milliseconds while the window lives on.
  const attempt = await spawnTerminal({ command: 'true', args: [] }, { cwd, rejectionWindowMs });

  assert.equal(attempt.ok, true, 'an early exit 0 means the window was handed over, not refused');
});

test('the fallback list advances past a terminal that is missing to one that works', async () => {
  // The heart of it: the first entry does not exist. Fire-and-forget treated that as
  // success, so the loop stopped on a terminal that was never there and the real one
  // was never tried.
  const result = await launchInFirstTerminal(
    [
      { command: 'cairnly-does-not-exist-xyz', args: [] },
      { command: 'false', args: [] },
      { command: 'sleep', args: ['2'] },
    ],
    { cwd, rejectionWindowMs },
  );

  assert.equal(result.ok, true, 'the working terminal at the end of the list should be reached');
  assert.equal(result.command, 'sleep');
  // Both earlier attempts are kept, so a log line can say which terminals were tried.
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /cairnly-does-not-exist-xyz.*ENOENT/);
  assert.match(result.errors[1], /false.*exited with code 1/);
});

test('a list where no terminal starts reports every attempt and no success', async () => {
  const result = await launchInFirstTerminal(
    [
      { command: 'cairnly-does-not-exist-xyz', args: [] },
      { command: 'false', args: [] },
    ],
    { cwd, rejectionWindowMs },
  );

  assert.equal(result.ok, false);
  assert.equal(result.command, undefined);
  assert.equal(result.errors.length, 2);
});
