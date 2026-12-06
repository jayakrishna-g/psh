/**
 * Entry points for the offline diagnostics that ship inside the installer.
 *
 * Windows gets batch files beside the executable, in `<install dir>\diagnostics`
 * (see `scripts/diagnostics/windows/`). macOS and Linux get shell
 * scripts in the packaged resources, in `<resources>/diagnostics/<platform>`
 * (macos or linux), which is what `process.resourcesPath` resolves to (see
 * `.../diagnostics/common/` for the shared core and `.../diagnostics/macos/`,
 * `.../diagnostics/linux/` for the per-platform entries). Both sets are staged
 * by `scripts/desktop-diagnostics-payload.cjs`.
 *
 * The whole point is that these work when the app does not, so each one is
 * started the way a user would start it themselves, in a terminal that stays open
 * with the output visible. Nothing here runs the checks in-process.
 */

import { access, chmod, constants } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { app, shell } from 'electron';
import log from 'electron-log/main.js';
import { launchInFirstTerminal, spawnTerminal } from './terminal-launch.js';

export type DiagnosticsScenario = 'diagnose' | 'fix' | 'restart';

/** The three scenarios the menu offers, in the order it offers them. */
export const DIAGNOSTICS_SCENARIOS: readonly DiagnosticsScenario[] = ['diagnose', 'fix', 'restart'];

const WINDOWS_LAUNCHERS: Record<DiagnosticsScenario, string> = {
  diagnose: 'cairnly_doctor_diagnose.cmd',
  fix: 'cairnly_doctor_fix.cmd',
  restart: 'cairnly_doctor_restart.cmd',
};

const POSIX_LAUNCHERS: Record<DiagnosticsScenario, string> = {
  diagnose: 'cairnly_doctor_diagnose.sh',
  fix: 'cairnly_doctor_fix.sh',
  restart: 'cairnly_doctor_restart.sh',
};

// macOS opens a .command through Terminal, which is what a double click does.
const MAC_LAUNCHERS: Record<DiagnosticsScenario, string> = {
  diagnose: 'cairnly_doctor_diagnose.command',
  fix: 'cairnly_doctor_fix.command',
  restart: 'cairnly_doctor_restart.command',
};

// The macOS and Linux payloads are staged into separate subdirectories of the
// resources (diagnostics/macos, diagnostics/linux), each self-contained for
// its platform; the subdirectory name is the payload key, not the node
// platform id, because a linux payload must never be reached from a mac build
// even by a stale override.
const POSIX_PAYLOAD_SUBDIR: Record<'darwin' | 'linux', string> = {
  darwin: 'macos',
  linux: 'linux',
};

// Tried in order on Linux, because there is no one terminal there. Each is given
// `bash <script>` rather than the script path, so a lost executable bit - which
// packaging and archive extraction do not promise to preserve - cannot matter.
const LINUX_TERMINALS: Array<{ command: string; args: (script: string) => string[] }> = [
  { command: 'x-terminal-emulator', args: (script) => ['-e', 'bash', script] },
  { command: 'gnome-terminal', args: (script) => ['--', 'bash', script] },
  { command: 'konsole', args: (script) => ['-e', 'bash', script] },
  { command: 'xfce4-terminal', args: (script) => ['-e', `bash ${script}`] },
  { command: 'xterm', args: (script) => ['-e', 'bash', script] },
];

export function diagnosticsSupported(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin' || process.platform === 'linux';
}

/**
 * An explicitly given payload directory, or null.
 *
 * This is what makes the entries usable from a development build: there,
 * `process.resourcesPath` is Electron's own Resources directory and nothing was
 * ever staged into it. Point it at a staged payload - written by
 * `desktop/scripts/desktop-diagnostics-payload.cjs`, including the `variant.env`
 * the POSIX entries read - and they behave exactly as they do when installed.
 */
function diagnosticsDirOverride(): string | null {
  const override = (process.env.CAIRNLY_DIAGNOSTICS_DIR || '').trim();
  return override ? override : null;
}

/**
 * Where the payload landed. On Windows `extraFiles` puts it beside the
 * executable; on macOS and Linux the afterPack hook copies it into the packaged
 * resources under a per-platform subdirectory, which is the only directory both
 * the AppImage and the .app expose at a stable path.
 *
 * The override is checked first, and before anything that needs the app to be
 * ready, so a development build can use it on Windows too.
 */
export function desktopDiagnosticsDir(): string {
  const override = diagnosticsDirOverride();
  if (override) return override;
  if (process.platform === 'win32') {
    return join(dirname(app.getPath('exe')), 'diagnostics');
  }
  return join(process.resourcesPath, 'diagnostics', POSIX_PAYLOAD_SUBDIR[process.platform as 'darwin' | 'linux']);
}

export function desktopDiagnosticsLauncher(scenario: DiagnosticsScenario): string {
  const names = process.platform === 'win32'
    ? WINDOWS_LAUNCHERS
    : process.platform === 'darwin'
      ? MAC_LAUNCHERS
      : POSIX_LAUNCHERS;
  return join(desktopDiagnosticsDir(), names[scenario]);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

// How long a launcher gets to prove it started. A terminal that cannot be executed
// fails immediately, one that refuses its arguments fails within a few tens of
// milliseconds, and the ones that open a window are gone in about the same time -
// so this is the window that tells "refused" apart from "handed over", and it costs
// the menu nothing because it is spent only when a terminal actually starts.
const TERMINAL_LAUNCH_WINDOW_MS = 400;

/**
 * Start a command and report whether it took, without ever throwing.
 *
 * `spawn` does not throw for a command that does not exist - it emits 'error'
 * asynchronously - so the old fire-and-forget version returned true for a terminal
 * that was never installed and left that error unhandled, which is an uncaught
 * exception in the main process. Every decision about failure or success is made by
 * terminal-launch.ts, which the test suite exercises against real processes.
 */
function spawnDetached(command: string, args: string[]): Promise<{ ok: boolean; error?: string }> {
  return spawnTerminal({ command, args }, {
    cwd: desktopDiagnosticsDir(),
    rejectionWindowMs: TERMINAL_LAUNCH_WINDOW_MS,
  });
}

/**
 * Open the diagnostics window for one scenario. Resolves with `ok: false` and a
 * message the caller can show rather than throwing: a missing launcher is a
 * packaging problem, not a reason to take the app down.
 */
export async function launchDesktopDiagnostics(
  scenario: DiagnosticsScenario,
): Promise<{ ok: boolean; error?: string }> {
  if (!diagnosticsSupported()) {
    log.warn(`[diagnostics] refused to launch ${scenario} on ${process.platform}`);
    return { ok: false, error: 'The diagnostics are not available on this platform.' };
  }

  // A development build has no payload to run, so say so rather than opening a
  // window that cannot start. CAIRNLY_DIAGNOSTICS_DIR is the way through, which keeps
  // the real launch path - chmod, Terminal, the console window - testable before
  // anything is packaged.
  if (!app.isPackaged && !diagnosticsDirOverride()) {
    return {
      ok: false,
      error:
        'The diagnostics ship with the installed app, so they are not available in this development build. '
        + 'Set CAIRNLY_DIAGNOSTICS_DIR to a staged payload to run them here.',
    };
  }

  const launcher = desktopDiagnosticsLauncher(scenario);
  if (!(await fileExists(launcher))) {
    log.warn(`[diagnostics] launcher missing: ${launcher}`);
    return {
      ok: false,
      error: `${launcher} is missing. Reinstalling Cairnly restores the diagnostics.`,
    };
  }

  if (process.platform === 'darwin') {
    return launchOnMac(scenario, launcher);
  }
  if (process.platform === 'linux') {
    return launchOnLinux(scenario, launcher);
  }
  return launchOnWindows(scenario, launcher);
}

/**
 * `open -a Terminal` is the ShellExecute path a double click takes, and it needs
 * no Automation permission. It does need the executable bit, which packaging does
 * not promise, so that is restored first.
 */
async function launchOnMac(
  scenario: DiagnosticsScenario,
  launcher: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    await chmod(launcher, 0o755);
  } catch (err) {
    log.warn(`[diagnostics] could not make ${launcher} executable:`, err instanceof Error ? err.message : err);
  }
  const opened = await spawnDetached('open', ['-a', 'Terminal', launcher]);
  if (opened.ok) {
    log.info(`[diagnostics] opened ${scenario} in Terminal: ${launcher}`);
    return { ok: true };
  }
  log.warn(`[diagnostics] could not open ${launcher} in Terminal:`, opened.error);
  const failure = await shell.openPath(launcher);
  if (!failure) return { ok: true };
  return { ok: false, error: failure };
}

async function launchOnLinux(
  scenario: DiagnosticsScenario,
  launcher: string,
): Promise<{ ok: boolean; error?: string }> {
  // Ordered outside in, and only the terminal that actually starts counts: a
  // missing one and one that refuses its arguments are both moved past, which is
  // what the fire-and-forget version got wrong.
  const result = await launchInFirstTerminal(
    LINUX_TERMINALS.map((terminal) => ({ command: terminal.command, args: terminal.args(launcher) })),
    { cwd: desktopDiagnosticsDir(), rejectionWindowMs: TERMINAL_LAUNCH_WINDOW_MS },
  );
  if (result.ok) {
    log.info(`[diagnostics] opened ${scenario} with ${result.command}: ${launcher}`);
    return { ok: true };
  }
  log.warn(`[diagnostics] no terminal emulator started ${launcher}:`, result.errors.join('; '));
  return {
    ok: false,
    error: 'No terminal emulator was found. Open one and run: bash ' + launcher,
  };
}

async function launchOnWindows(
  scenario: DiagnosticsScenario,
  launcher: string,
): Promise<{ ok: boolean; error?: string }> {
  const failure = await shell.openPath(launcher);
  if (!failure) {
    log.info(`[diagnostics] opened ${scenario} via ${launcher}`);
    return { ok: true };
  }

  // ShellExecute had no handler for the file, or was refused. `cmd /c start`
  // reaches the same batch file without depending on the association.
  log.warn(`[diagnostics] openPath refused ${launcher}: ${failure}; falling back to cmd.exe`);
  const started = await spawnDetached('cmd.exe', ['/c', 'start', '', launcher]);
  if (started.ok) {
    return { ok: true };
  }
  return { ok: false, error: failure };
}
