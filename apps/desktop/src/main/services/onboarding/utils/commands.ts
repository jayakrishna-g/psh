import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import which from 'which';
import { isBetaReleaseSignal } from './release-channel.js';
import { desktopHttp } from '../../../net/desktop-fetch.js';

const execFileAsync = promisify(execFile);

export type InstallCommand = {
  command: string;
  args: string[];
  display: string;
};

export type ClientManifest = {
  cli?: {
    package_name?: string;
    command_name?: string;
    version?: string;
    npx_package_name?: string;
    download_url?: string;
  };
  vscode?: {
    package_name?: string;
    command_name?: string;
    version?: string;
    download_url?: string;
  };
};

export type CommandInstallStatus = 'installed' | 'not_installed' | 'outdated';

export type CliInstallAvailability = {
  canInstall: boolean;
  installBlockedReason: string | null;
};

export type CliVariantIdentity = {
  variant?: string | null;
  cliCommand?: string | null;
  cliPackageName?: string | null;
  electronUpdateChannel?: string | null;
};

export type CliIdentity = {
  commandName: string;
  packageName: string;
};

export type RunInstallOptions = {
  successMessage?: string;
};

export type CommandCaptureResult = {
  ok: boolean;
  stdout: string;
  stderr: string;
};

export const STABLE_CLI_COMMAND = 'zod';
export const BETA_CLI_COMMAND = 'zod-beta';
export const DEV_CLI_COMMAND = 'zod-dev';
export const STABLE_CLI_PACKAGE = 'zod-cli';
export const BETA_CLI_PACKAGE = 'zod-cli-beta';
export const DEV_CLI_PACKAGE = 'zod-cli-dev';

export function npmRegistry(): string {
  return (
    process.env.ZOD_NPM_REGISTRY_URL
    || process.env.NPM_REGISTRY_URL
    || 'https://registry.npmjs.org/'
  );
}

export function gatewayUrl(): string | null {
  return (
    process.env.RUNTIME_API_GATEWAY_URL
    || process.env.ZOD_RUNTIME_API_GATEWAY_URL
    || null
  );
}

export async function fetchClientManifest(): Promise<ClientManifest | null> {
  const base = gatewayUrl();
  if (!base) return null;
  try {
    const response = await desktopHttp(`${base.replace(/\/+$/, '')}/client-manifest`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    return await response.json() as ClientManifest;
  } catch {
    return null;
  }
}

export async function findCommand(command: string): Promise<string | null> {
  const direct = await which(command, { nothrow: true });
  if (direct) return direct;
  if (process.platform === 'win32') return null;
  const shell = process.env.SHELL || '/bin/zsh';
  const result = await captureCommand(shell, ['-l', '-c', `command -v ${command}`], 5_000);
  if (!result.ok) return null;
  return result.stdout.trim().split(/\r?\n/).find(Boolean) ?? null;
}

export async function commandVersion(command: string, args = ['--version']): Promise<string | null> {
  const result = await captureCommand(command, args, 10_000);
  if (!result.ok) return null;
  const text = `${result.stdout}\n${result.stderr}`.trim();
  return text.split(/\s+/).find(Boolean) ?? null;
}

export async function captureCommand(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<CommandCaptureResult> {
  let managed;
  try {
    managed = managedCommandSpawn(command, args);
  } catch (error) {
    return {
      ok: false,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    const result = await execFileAsync(managed.command, managed.args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      ...managed.options,
    });
    return {
      ok: true,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    };
  } catch (error: unknown) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr?.trim() || failure.message || '',
    };
  }
}

export function commandInstallStatus(
  commandPath: string | null,
  version: string | null,
  requiredVersion: string,
): CommandInstallStatus {
  if (!commandPath) return 'not_installed';
  if (!version) return 'outdated';
  return version.trim() === requiredVersion.trim() ? 'installed' : 'outdated';
}

export function cliInstallAvailability(
  nodePath: string | null,
  npmPath: string | null,
): CliInstallAvailability {
  if (!nodePath) {
    return {
      canInstall: false,
      installBlockedReason: 'Node.js is required to install the Zod CLI.',
    };
  }
  if (!npmPath) {
    return {
      canInstall: false,
      installBlockedReason: 'npm is required to install the Zod CLI.',
    };
  }
  return { canInstall: true, installBlockedReason: null };
}

export function cliIdentityForDesktopVersion(
  desktopVersion: string,
  identity: CliVariantIdentity,
): CliIdentity {
  const variantName = typeof identity.variant === 'string' ? identity.variant.trim().toLowerCase() : '';
  const configuredCommand = typeof identity.cliCommand === 'string' ? identity.cliCommand.trim() : '';
  const configuredPackage = typeof identity.cliPackageName === 'string' ? identity.cliPackageName.trim() : '';
  if (isBetaReleaseSignal(identity.variant, desktopVersion, identity.electronUpdateChannel)) {
    return { commandName: BETA_CLI_COMMAND, packageName: BETA_CLI_PACKAGE };
  }
  if (variantName === 'dev') {
    return {
      commandName: configuredCommand && ![STABLE_CLI_COMMAND, BETA_CLI_COMMAND].includes(configuredCommand)
        ? configuredCommand
        : DEV_CLI_COMMAND,
      packageName: configuredPackage && ![STABLE_CLI_PACKAGE, BETA_CLI_PACKAGE].includes(configuredPackage)
        ? configuredPackage
        : DEV_CLI_PACKAGE,
    };
  }

  return {
    commandName: configuredCommand && configuredCommand !== BETA_CLI_COMMAND
      ? configuredCommand
      : STABLE_CLI_COMMAND,
    packageName: configuredPackage && configuredPackage !== BETA_CLI_PACKAGE
      ? configuredPackage
      : STABLE_CLI_PACKAGE,
  };
}

export function buildCliInstallCommand({
  packageName,
  version,
  registry,
}: {
  packageName: string;
  version: string;
  registry: string;
}): string {
  return `npm install -g ${packageName}@${version} --registry ${registry}`;
}

export function buildBrewInstallCommand(packageName: string): string {
  return `brew install ${packageName}`;
}

export function normalizeGitLabHost(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '') || null;
}

export function buildGitLabLoginCommand(host: string | null | undefined): string {
  const normalized = normalizeGitLabHost(host);
  return normalized ? `glab auth login --hostname ${normalized}` : 'glab auth login';
}

export function gitLabHost(): string | null {
  return normalizeGitLabHost(process.env.GITLAB_HOST || process.env.GITLAB_URL || null);
}

export async function gitLabInstaller(commandName: string): Promise<InstallCommand | null> {
  const brew = await findCommand('brew');
  if (brew) {
    return {
      command: brew,
      args: ['install', commandName],
      display: buildBrewInstallCommand(commandName),
    };
  }
  if (process.platform === 'win32') {
    const winget = await findCommand('winget');
    if (winget) {
      return {
        command: winget,
        args: ['install', '--id', 'glab.glab', '-e'],
        display: 'winget install --id glab.glab -e',
      };
    }
  }
  return null;
}

const INSTALL_OUTPUT_LIMIT = 12_000;
const INSTALL_OUTPUT_LINES = 10;

function appendBoundedOutput(current: string, chunk: Buffer | string): string {
  const next = current + chunk.toString();
  return next.length > INSTALL_OUTPUT_LIMIT ? next.slice(-INSTALL_OUTPUT_LIMIT) : next;
}

function installOutputSummary(output: string): string | null {
  const lines = output
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(-INSTALL_OUTPUT_LINES);
  return lines.length > 0 ? lines.join('\n') : null;
}

/**
 * Build the spawn config for invoking a managed command that may resolve to a
 * `.cmd`/`.bat` shim on Windows (npm.cmd, code.cmd, glab.cmd).
 *
 * Node 18.20+ refuses to spawn a `.cmd`/`.bat` without a shell, but with
 * `shell:true` it does NOT quote arguments — so a path with a space (e.g. a
 * VSIX under `C:\Users\First Last\…`) or a shell metacharacter would be
 * re-split or interpreted by cmd.exe. We detect the shim case, quote each token
 * ourselves (see {@link quoteWindowsShellToken}), and set `windowsHide` to
 * suppress the cmd.exe console flash. Non-shim invocations pass through verbatim
 * (with `windowsHide` only).
 *
 * Throws if a token contains something cmd.exe can't quote safely (see
 * `quoteWindowsShellToken`); callers that must not reject convert it to a
 * failure result.
 */
export function managedCommandSpawn(command: string, args: string[]): {
  command: string;
  args: string[];
  options: { shell: boolean; windowsHide: true };
} {
  const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  if (!needsShell) {
    return { command, args, options: { shell: false, windowsHide: true } };
  }
  return {
    command: quoteWindowsShellToken(command),
    args: args.map(quoteWindowsShellToken),
    options: { shell: true, windowsHide: true },
  };
}

/**
 * Quote one token for a cmd.exe command line — only used when spawning with
 * `shell:true` on Windows (a `.cmd`/`.bat` shim). Wrapping in double quotes
 * neutralizes whitespace and `& | < > ^ ( )`, BUT cmd.exe still performs
 * `%VAR%` expansion inside quotes (and `!VAR!` under delayed expansion), and its
 * quote-escaping convention differs from CreateProcess's. So a matched `%…%` /
 * `!…!` pair, a literal `"`, or a newline cannot be passed through a `.cmd`
 * safely — there is no reliable cmd.exe escape for them. We FAIL CLOSED on those
 * (throw) rather than silently corrupt the argument or risk quote injection;
 * none of our managed-install args legitimately contain them. A lone `%`/`!`
 * (no matching pair, e.g. a path component) is harmless and passes through.
 */
export function quoteWindowsShellToken(value: string): string {
  const unsafe =
    /%[^%\r\n]*%/.test(value) ? '%VAR% expansion'
      : /![^!\r\n]*!/.test(value) ? '!VAR! delayed expansion'
        : /["\r\n]/.test(value) ? 'a quote or newline'
          : null;
  if (unsafe) {
    throw new Error(
      `Refusing to pass ${JSON.stringify(value)} through a Windows .cmd shim: `
      + `it contains ${unsafe}, which cmd.exe cannot quote safely.`,
    );
  }
  if (value !== '' && !/[\s&|<>^()]/.test(value)) return value;
  return `"${value}"`;
}

export function runInstall(
  command: string,
  args: string[],
  options: RunInstallOptions = {},
): Promise<{ ok: boolean; message: string }> {
  return new Promise((resolve) => {
    let output = '';
    let managed;
    try {
      managed = managedCommandSpawn(command, args);
    } catch (err) {
      resolve({ ok: false, message: err instanceof Error ? err.message : String(err) });
      return;
    }
    const child = spawn(managed.command, managed.args, {
      detached: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...managed.options,
    });
    child.stdout?.on('data', (chunk) => {
      output = appendBoundedOutput(output, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      output = appendBoundedOutput(output, chunk);
    });
    child.on('error', (error) => {
      resolve({ ok: false, message: error.message });
    });
    child.on('exit', (code) => {
      const summary = installOutputSummary(output);
      resolve({
        ok: code === 0,
        message: code === 0
          ? options.successMessage ?? 'Installed successfully.'
          : [
            `Installer exited with code ${code ?? 'unknown'}.`,
            summary,
          ].filter(Boolean).join('\n'),
      });
    });
  });
}
