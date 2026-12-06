/**
 * Remote platform detection for SSH runtime provisioning.
 *
 * The PyApp runtime launchers are built for exactly four SSH-capable targets
 * (linux-x64, linux-arm64, darwin-arm64, darwin-x64), Linux being glibc-only
 * with a 2.17 floor. One probe round trip classifies the remote host so the
 * matching launcher can be staged — or a clear, user-facing error surfaces
 * before anything is transferred.
 */

import { sshExecSafeAsync, type SSHOpts } from './bootstrap.js';

export const MIN_REMOTE_GLIBC = '2.17';

export type RemotePlatformKey = 'linux-x64' | 'linux-arm64' | 'darwin-x64' | 'darwin-arm64';
export type RemotePlatform = 'linux' | 'darwin';
export type RemoteRuntimeEnvironment = {
  platform: RemotePlatform;
  shell: string | null;
};

export type RemotePlatformProbe =
  | ({ ok: true; platformKey: RemotePlatformKey } & RemoteRuntimeEnvironment)
  | { ok: false; reason: 'musl' | 'windows' | 'glibc-too-old' | 'unknown'; detail: string };

/**
 * One round trip; each line answers one question:
 *   1. `uname -s` — OS
 *   2. `uname -m` — architecture
 *   3. `getconf GNU_LIBC_VERSION`, falling back to `ldd --version` — libc
 *   4. common musl loader paths (empty elsewhere)
 *   5. the login shell reported by the remote environment
 */
export function buildRemotePlatformProbeCommand(): string {
  return [
    'uname -s',
    'uname -m',
    '(getconf GNU_LIBC_VERSION 2>/dev/null || ldd --version 2>&1 | head -n 1 || true)',
    '(ls /lib/ld-musl-* /lib64/ld-musl-* /usr/lib/ld-musl-* 2>/dev/null || true)',
    `printf '__CAIRNLY_SHELL__=%s\\n' "\${SHELL:-}"`,
  ].join('; ');
}

function parseGlibcVersion(line: string): string | null {
  if (!/(?:glibc|gnu\s+libc)/i.test(line)) return null;
  const versions = line.match(/\d+(?:\.\d+)+/g);
  return versions?.at(-1) ?? null;
}

function glibcBelowFloor(version: string): boolean {
  const parse = (value: string) => value.split('.').map((part) => Number.parseInt(part, 10));
  const actual = parse(version);
  const floor = parse(MIN_REMOTE_GLIBC);
  for (let index = 0; index < Math.max(actual.length, floor.length); index += 1) {
    const a = actual[index] ?? 0;
    const b = floor[index] ?? 0;
    if (a !== b) return a < b;
  }
  return false;
}

/** Pure classifier over the probe output — separately exported for unit tests. */
export function parseRemotePlatformProbe(stdout: string): RemotePlatformProbe {
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  const [osLine = '', archLine = ''] = lines;
  const shellMarker = lines.find((line) => line.startsWith('__CAIRNLY_SHELL__='));
  const shellValue = shellMarker?.slice('__CAIRNLY_SHELL__='.length).trim() ?? '';
  const shell = shellValue || null;
  const rest = lines.slice(2).filter((line) => !line.startsWith('__CAIRNLY_SHELL__='));
  const glibcLine = rest.find((line) => /(?:glibc|gnu\s+libc)/i.test(line)) ?? '';
  const muslMarker = rest.some((line) => /(?:ld-musl|musl\s+libc)/i.test(line));

  if (!osLine) {
    return { ok: false, reason: 'unknown', detail: 'Remote platform probe returned no output.' };
  }

  if (/^(mingw|msys|cygwin)/i.test(osLine) || /is not recognized/i.test(stdout)) {
    return {
      ok: false,
      reason: 'windows',
      detail: 'Windows SSH remotes are not supported yet.',
    };
  }

  const arch = /^(x86_64|amd64)$/i.test(archLine)
    ? 'x64'
    : /^(aarch64|arm64)$/i.test(archLine)
      ? 'arm64'
      : null;

  if (/^darwin$/i.test(osLine)) {
    if (!arch) {
      return { ok: false, reason: 'unknown', detail: `Unsupported macOS architecture: ${archLine || '(none)'}` };
    }
    return { ok: true, platformKey: `darwin-${arch}`, platform: 'darwin', shell };
  }

  if (/^linux$/i.test(osLine)) {
    if (!arch) {
      return { ok: false, reason: 'unknown', detail: `Unsupported Linux architecture: ${archLine || '(none)'}` };
    }
    const glibcVersion = parseGlibcVersion(glibcLine);
    if (muslMarker && !glibcVersion) {
      return {
        ok: false,
        reason: 'musl',
        detail: `Remote host uses musl libc (e.g. Alpine); the Cairnly runtime requires glibc >= ${MIN_REMOTE_GLIBC} Linux or macOS remotes.`,
      };
    }
    if (glibcVersion && glibcBelowFloor(glibcVersion)) {
      return {
        ok: false,
        reason: 'glibc-too-old',
        detail: `Remote glibc ${glibcVersion} is older than the required ${MIN_REMOTE_GLIBC}.`,
      };
    }
    if (!glibcVersion) {
      return {
        ok: false,
        reason: 'unknown',
        detail: `Could not verify glibc >= ${MIN_REMOTE_GLIBC} on the remote Linux host.`,
      };
    }
    return { ok: true, platformKey: `linux-${arch}`, platform: 'linux', shell };
  }

  return { ok: false, reason: 'unknown', detail: `Unsupported remote OS: ${osLine}` };
}

/** Probe the remote host and classify its platform. */
export async function probeRemotePlatform(opts: SSHOpts): Promise<RemotePlatformProbe> {
  const result = await sshExecSafeAsync(opts, buildRemotePlatformProbeCommand(), 15_000);
  if (!result.ok && !result.stdout) {
    return {
      ok: false,
      reason: 'unknown',
      detail: result.stderr || 'Failed to probe the remote platform over SSH.',
    };
  }
  return parseRemotePlatformProbe(result.stdout);
}
