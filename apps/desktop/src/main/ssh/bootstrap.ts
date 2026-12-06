/**
 * Remote Runtime Bootstrap — check, install, and start the Cairnly runtime
 * on a remote machine via SSH.
 *
 * All commands are executed over SSH using the system `ssh` binary,
 * so the user's ~/.ssh/config, keys, and agent are respected.
 *
 * Provisioning uses the PyApp runtime binary: trusted metadata for the matching
 * platform launcher is resolved from the packaged runtime-bin manifest or its
 * canonical `artifactManifest`. The remote reuses its versioned cache or
 * downloads the launcher directly; only a failed remote download materializes
 * the local fallback (`downloadRuntimeBinary`) and streams it over SSH stdin.
 * The launcher is verified and warmed (`warmPackagedRuntimeAssets`) before the
 * remote activation pointer flips. No shell installer is streamed.
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import electron from 'electron';
import {
  downloadRuntimeBinary,
  PACKAGED_RUNTIME_INSTALL_DIR_ENV_KEY,
  resolveRuntimeBinary,
  resolveRuntimeBinaryDownloadEntry,
  type RuntimeBinaryManifest,
  runtimeInstallRoot,
  runtimeUserTimeZone,
  runtimeVariantHomeDirectory,
  runtimeVersionLayoutSegments,
  RUNTIME_BINARY_DIR_NAME,
  RUNTIME_BINARY_MANIFEST_NAME,
  variant,
  warmPackagedRuntimeAssets,
} from 'cairnly-runtime-bindings/node';

import { requiredRuntimeVersion as resolveRequiredRuntimeVersion } from '../config/version.js';
import { sshCommands } from './sessions.js';
import { SSH_PYTHON_UNAVAILABLE } from './terminal-session.js';
import {
  probeRemotePlatform,
  type RemotePlatformKey,
  type RemotePlatformProbe,
  type RemoteRuntimeEnvironment,
} from './remote-platform.js';
import log from 'electron-log/main.js';

export type RemoteRuntimeForceStopTarget = { pid: number; processStartedAt: number };

export type RemoteRuntimeBootstrapFailure = {
  code: string;
  message: string;
  retryable: boolean;
  requestId?: string;
  /** Verified birth identity from a failed stop; never renderer-supplied. */
  forceStopTarget?: RemoteRuntimeForceStopTarget;
};

export type RemoteRuntimeDiagnostic = {
  source: 'runtime.log' | 'server.log' | 'access.log';
  content: string;
  truncated: boolean;
  sizeBytes?: number;
};

export type BootstrapFailurePhase = 'check' | 'install' | 'auth' | 'start';

export type BootstrapResult =
  | {
      ok: true;
      version?: string;
      alreadyRunning?: boolean;
      runtimePort: number;
      runtimeTransportToken?: string;
    }
  | {
      ok: false;
      error: string;
      phase: BootstrapFailurePhase;
      runtimeFailure?: RemoteRuntimeBootstrapFailure;
      runtimeDiagnostics?: RemoteRuntimeDiagnostic[];
    };

export type RemoteBootstrapResult =
  | (Extract<BootstrapResult, { ok: true }> & RemoteRuntimeEnvironment)
  | Extract<BootstrapResult, { ok: false }>;

export type RemoteRuntimeStatus = {
  running: boolean;
  healthy: boolean;
  version?: string;
  variant?: string;
  capabilities: string[];
  protocolVersion?: number;
  installed: boolean;
  pid?: number | null;
  port?: number | null;
  lockPath?: string | null;
  statusCommandAvailable: boolean;
  error?: string;
};

export type SSHOpts = {
  host: string;
  user: string;
  sshPort?: number;
  identityFile?: string;
  /** SSH config Host alias — used instead of user@host so SSH loads all config. */
  configAlias?: string;
};

export type RemoteBootstrapPhase =
  | 'checking'
  | 'detecting_platform'
  | 'resolving_artifact'
  | 'downloading_binary'
  | 'transferring_binary'
  | 'verifying_binary'
  | 'configuring'
  | 'warming_runtime'
  | 'authenticating'
  | 'starting'
  | 'ready';

export type RemoteBootstrapProgress = {
  phase: RemoteBootstrapPhase;
  message: string;
};

export type RemoteBootstrapProgressListener = (progress: RemoteBootstrapProgress) => void;

export type SSHExecSafeResult = {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** Remote command exit code, when the command ran and exited. */
  exitCode?: number | string;
  /** True when we killed it at the deadline rather than ssh returning. */
  timedOut?: boolean;
};

/**
 * ssh prints non-fatal notices on stderr — most commonly
 * "Warning: Identity file ... not accessible" — and then carries on to other
 * auth methods. Surfacing the last stderr line verbatim therefore shows a
 * warning as though it were the cause, hiding the real failure. Keep only the
 * lines that can actually explain one.
 */
export function sshFailureSummary(result: SSHExecSafeResult, timeoutMs: number): string {
  if (result.timedOut) {
    return `no response within ${Math.round(timeoutMs / 1000)}s — the host may be asleep, unreachable, or still starting`;
  }
  const meaningful = result.stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !/^warning:/i.test(line));
  const detail = meaningful.length > 0 ? meaningful.join('; ') : 'could not connect';
  return result.exitCode !== undefined ? `${detail} (exit ${result.exitCode})` : detail;
}

export function parseRemoteRuntimeFailurePayload(
  payload: Record<string, unknown> | null,
  fallback: { code: string; message: string; retryable: boolean },
): RemoteRuntimeBootstrapFailure {
  const rawCode = payload?.error ?? payload?.code;
  const rawMessage = payload?.message;
  const rawRequestId = payload?.request_id ?? payload?.requestId;
  const details = payload?.details as Record<string, unknown> | undefined;
  const target = details?.force_stop_target as Record<string, unknown> | undefined;
  const forceStopTarget = rawCode === 'runtime_stop_failed' && details?.reason !== 'permission_denied' && target
    && Number.isSafeInteger(target.pid) && (target.pid as number) > 0
    && typeof target.process_started_at === 'number' && Number.isFinite(target.process_started_at) && target.process_started_at > 0
    ? { pid: target.pid as number, processStartedAt: target.process_started_at } : undefined;
  return {
    code: typeof rawCode === 'string' && rawCode ? rawCode : fallback.code,
    message: typeof rawMessage === 'string' && rawMessage ? rawMessage : fallback.message,
    retryable: typeof payload?.retryable === 'boolean'
      ? payload.retryable
      : fallback.retryable,
    ...(typeof rawRequestId === 'string' && rawRequestId
      ? { requestId: rawRequestId }
      : {}),
    ...(forceStopTarget ? { forceStopTarget } : {}),
  };
}

const SSH_EXEC_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_STAGED_SESSION_TOKEN_BYTES = 64 * 1024;
const REMOTE_RUNTIME_DIAGNOSTIC_TAIL_BYTES = 32 * 1024;
const PACKAGED_RUNTIME_ROUTING_ENV_KEYS = [
  'API_GATEWAY_URL',
  'DEV_MODE',
  'INTERNET_PROBE_URL',
  'REGISTRY_URL',
  'RUNTIME_API_GATEWAY_URL',
  'RUNTIME_INTERNET_PROBE_URL',
  'RUNTIME_REGISTRY_URL',
  'RUNTIME_SUPABASE_ANON_KEY',
  'RUNTIME_SUPABASE_URL',
  'RUNTIME_WEB_CLIENT_BFF_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_URL',
  'USER_TIMEZONE',
  'WEB_CLIENT_BFF_URL',
  'CAIRNLY_MESH_SECRET',
  'CAIRNLY_RUNTIME_CONFIG',
  'CAIRNLY_USER_TIMEZONE',
  'CAIRNLY_VARIANT',
  'CAIRNLY_VARIANT_FILE',
] as const;
const REMOTE_RUNTIME_DIAGNOSTIC_SOURCES = new Set<RemoteRuntimeDiagnostic['source']>([
  'runtime.log',
  'server.log',
  'access.log',
]);

function redactRemoteRuntimeDiagnostic(content: string): string {
  const secretKey = '(?:api[_-]?key|access[_-]?token|session[_-]?token|transport[_-]?token|token|secret|password)';
  return content
    .replace(
      /(["']?(?:authorization|cookie|set-cookie)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|(?:bearer|basic)\s+[^\s,;}]+|[^\s,;}]+)/gi,
      '$1[redacted]',
    )
    .replace(/\bbearer\s+[a-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(
      new RegExp(`(["']?${secretKey}["']?\\s*[:=]\\s*)(["'])([^\\r\\n]*?)\\2`, 'gi'),
      '$1$2[redacted]$2',
    )
    .replace(
      new RegExp(`(["']?${secretKey}["']?\\s*[:=]\\s*)[^\\s,;}]+`, 'gi'),
      '$1[redacted]',
    )
    .replace(/([?&](?:api[_-]?key|access[_-]?token|session[_-]?token|token)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\b/g, '[redacted jwt]');
}

function boundedUtf8Tail(content: string): { content: string; truncated: boolean } {
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length <= REMOTE_RUNTIME_DIAGNOSTIC_TAIL_BYTES) {
    return { content, truncated: false };
  }
  let start = bytes.length - REMOTE_RUNTIME_DIAGNOSTIC_TAIL_BYTES;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return { content: bytes.subarray(start).toString('utf8'), truncated: true };
}

export function parseRemoteRuntimeDiagnostics(
  payload: Record<string, unknown> | null,
): RemoteRuntimeDiagnostic[] {
  const rawDiagnostics = payload?.runtime_diagnostics;
  if (!Array.isArray(rawDiagnostics)) return [];

  const diagnostics: RemoteRuntimeDiagnostic[] = [];
  const seenSources = new Set<RemoteRuntimeDiagnostic['source']>();
  for (const rawDiagnostic of rawDiagnostics) {
    if (!rawDiagnostic || typeof rawDiagnostic !== 'object') continue;
    const raw = rawDiagnostic as Record<string, unknown>;
    const source = raw.source;
    if (
      typeof source !== 'string'
      || !REMOTE_RUNTIME_DIAGNOSTIC_SOURCES.has(source as RemoteRuntimeDiagnostic['source'])
      || seenSources.has(source as RemoteRuntimeDiagnostic['source'])
      || typeof raw.content !== 'string'
    ) continue;

    const sanitized = redactRemoteRuntimeDiagnostic(raw.content);
    const bounded = boundedUtf8Tail(sanitized);
    const diagnosticSource = source as RemoteRuntimeDiagnostic['source'];
    seenSources.add(diagnosticSource);
    diagnostics.push({
      source: diagnosticSource,
      content: bounded.content,
      truncated: raw.truncated === true || bounded.truncated,
      ...(typeof raw.size_bytes === 'number' && Number.isSafeInteger(raw.size_bytes) && raw.size_bytes >= 0
        ? { sizeBytes: raw.size_bytes }
        : {}),
    });
  }
  return diagnostics;
}

export function parseRemoteRuntimeCommandPayload(
  stream: string,
): Record<string, unknown> | null {
  const rendered = stream.trim();
  if (!rendered) return null;
  const candidates = [rendered, ...rendered.split(/\r?\n/).reverse()];
  const visited = new Set<string>();
  for (const candidate of candidates) {
    const value = candidate.trim();
    if (!value || visited.has(value)) continue;
    visited.add(value);
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // OpenSSH can write notices before the CLI's final JSON line.
    }
  }
  return null;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Stream raw file bytes over the authenticated host's command channel. */
export function sshSpawnStream(opts: SSHOpts, remoteCmd: string): { stream: Readable } {
  return sshCommands.stream(opts, remoteCmd);
}

/** Execute without starting a second SSH process or collecting a password. */
export async function sshExecSafeAsync(
  opts: SSHOpts,
  remoteCmd: string,
  timeoutMs = 30_000,
): Promise<SSHExecSafeResult> {
  return sshCommands.run(opts, remoteCmd, { timeoutMs, maxBufferBytes: SSH_EXEC_MAX_BUFFER_BYTES });
}

/** Binary uploads never pass through the authentication terminal. */
export async function sshExecWithBinaryInput(
  opts: SSHOpts,
  remoteCmd: string,
  input: Buffer | Readable | string,
  timeoutMs = 600_000,
  maxBufferBytes = SSH_EXEC_MAX_BUFFER_BYTES,
): Promise<SSHExecSafeResult> {
  return sshCommands.run(opts, remoteCmd, { input, timeoutMs, maxBufferBytes });
}

function remoteCairnlyHome(): string {
  return path.posix.join('$HOME', runtimeVariantHomeDirectory(variant));
}

function remoteRuntimeRoot(): string {
  return path.posix.join(remoteCairnlyHome(), 'runtime');
}

function remoteRuntimeLauncher(): string {
  return path.posix.join(remoteRuntimeRoot(), 'bin', variant.runtimeCommand);
}

function remoteVersionLayout(version: string, platformKey: RemotePlatformKey) {
  const segments = runtimeVersionLayoutSegments({ runtimeVersion: version, platformKey });
  const root = remoteRuntimeRoot();
  const resolve = (parts: readonly string[]): string => path.posix.join(root, ...parts);
  return {
    versionRoot: resolve(segments.versionDir),
    packagedRuntimeBinaryPath: resolve(segments.packagedRuntimeBinaryPath),
    pyappInstallDir: resolve(segments.pyappInstallDir),
  };
}

function remoteShellVersionLayout() {
  const versionToken = '__CAIRNLY_VERSION__';
  const platformToken = '__CAIRNLY_PLATFORM__';
  const segments = runtimeVersionLayoutSegments({
    runtimeVersion: versionToken,
    platformKey: platformToken,
  });
  const render = (parts: readonly string[]): string => parts
    .map((part) => part === versionToken ? '$VERSION' : part === platformToken ? '$PLATFORM' : part)
    .join('/');
  const relativeToVersion = (parts: readonly string[]): string => render(parts.slice(segments.versionDir.length));
  return {
    versionDir: render(segments.versionDir),
    packagedRuntimeBinaryPath: relativeToVersion(segments.packagedRuntimeBinaryPath),
    pyappInstallDir: relativeToVersion(segments.pyappInstallDir),
  };
}

export function buildRuntimeStatusCommand(userId?: string): string {
  const args = [remoteRuntimeLauncher(), 'status', '--json'];
  if (userId?.trim()) {
    args.push('--user-id', shellQuote(userId.trim()));
  }
  return args.join(' ');
}

export const REMOTE_RUNTIME_NOT_INSTALLED_MARKER = '__CAIRNLY_RUNTIME_NOT_INSTALLED__';

export function buildRuntimeStatusProbeCommand(userId?: string): string {
  const launcher = remoteRuntimeLauncher();
  const activation = `${remoteRuntimeRoot()}/current-runtime`;
  return [
    `if test -x "${launcher}" && test -s "${activation}"; then`,
    `  exec ${buildRuntimeStatusCommand(userId)}`,
    'fi',
    `printf '%s\\n' '${REMOTE_RUNTIME_NOT_INSTALLED_MARKER}'`,
  ].join('\n');
}

export function buildRuntimeStopCommand(userId?: string, forceStopTarget?: RemoteRuntimeForceStopTarget): string {
  const args = [remoteRuntimeLauncher(), 'stop'];
  if (userId?.trim()) {
    args.push('--user-id', shellQuote(userId.trim()));
  }
  if (forceStopTarget) {
    if (!userId?.trim()) throw new Error('Force stop requires an authenticated user scope.');
    if (!Number.isSafeInteger(forceStopTarget.pid) || forceStopTarget.pid <= 0
      || !Number.isFinite(forceStopTarget.processStartedAt) || forceStopTarget.processStartedAt <= 0) {
      throw new Error('Force stop requires a verified process identity.');
    }
    args.push('--json', '--force', '--expected-pid', String(forceStopTarget.pid), '--expected-started-at', String(forceStopTarget.processStartedAt));
  }
  return args.join(' ');
}

// ── PyApp provisioning commands ──────────────────────────────────────────────
//
// Every path below embeds `$HOME` in double quotes so the REMOTE shell expands
// it; nothing is expanded locally. Heredocs use quoted delimiters so their
// content lands byte-for-byte.

/** Hash the installed launcher itself — a stale marker must never skip repair. */
export function buildRemoteBinaryCheckCommand(version: string, platformKey: RemotePlatformKey): string {
  const binary = remoteVersionLayout(version, platformKey).packagedRuntimeBinaryPath;
  return [
    'set -eu',
    `FILE="${binary}"`,
    'test -x "$FILE" || exit 0',
    'if command -v sha256sum >/dev/null 2>&1; then',
    `  sha256sum "$FILE" | awk '{print $1}'`,
    'elif command -v shasum >/dev/null 2>&1; then',
    `  shasum -a 256 "$FILE" | awk '{print $1}'`,
    'fi',
  ].join('\n');
}

/** mkdir + `cat > <binary>.partial` — the transfer target for streamed stdin. */
export function buildRemoteStageCommand(version: string, platformKey: RemotePlatformKey): string {
  const binary = remoteVersionLayout(version, platformKey).packagedRuntimeBinaryPath;
  const dir = path.posix.dirname(binary);
  return `mkdir -p "${dir}" && cat > "${binary}.partial"`;
}

function remoteDownloadPartialPath(binary: string, stageId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(stageId)) {
    throw new Error('Invalid remote runtime download stage id');
  }
  return `${binary}.download-${stageId}.partial`;
}

/** Download a manifest-authorized launcher to an attempt-isolated partial path. */
export function buildRemoteDownloadCommand(
  version: string,
  platformKey: RemotePlatformKey,
  url: string,
  stageId: string,
): string {
  const binary = remoteVersionLayout(version, platformKey).packagedRuntimeBinaryPath;
  const partial = remoteDownloadPartialPath(binary, stageId);
  const dir = path.posix.dirname(binary);
  const quotedUrl = shellQuote(url);
  return [
    'set -eu',
    `PARTIAL="${partial}"`,
    `mkdir -p "${dir}"`,
    'if command -v curl >/dev/null 2>&1; then',
    `  curl --fail --location --silent --show-error --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 540 --proto '=http,https' --proto-redir '=http,https' --output "$PARTIAL" -- ${quotedUrl}`,
    'elif command -v wget >/dev/null 2>&1; then',
    `  wget -q -T 20 -t 3 -O "$PARTIAL" -- ${quotedUrl}`,
    'else',
    '  echo "remote host has no curl or wget; cannot download the runtime binary" >&2',
    '  exit 127',
    'fi',
  ].join('\n');
}

/**
 * Publish a completed direct download for the common verification step.
 * This is a separate SSH command so a timed-out downloader can never promote
 * itself after the binary-copy fallback has started.
 */
export function buildRemotePromoteDownloadCommand(
  version: string,
  platformKey: RemotePlatformKey,
  stageId: string,
): string {
  const binary = remoteVersionLayout(version, platformKey).packagedRuntimeBinaryPath;
  const partial = remoteDownloadPartialPath(binary, stageId);
  return [
    'set -eu',
    `FILE="${binary}"`,
    `PARTIAL="${partial}"`,
    'test -f "$PARTIAL"',
    'mv -f "$PARTIAL" "$FILE.partial"',
  ].join('\n');
}

export function buildRemoteDiscardDownloadCommand(
  version: string,
  platformKey: RemotePlatformKey,
  stageId: string,
): string {
  const binary = remoteVersionLayout(version, platformKey).packagedRuntimeBinaryPath;
  const partial = remoteDownloadPartialPath(binary, stageId);
  return `rm -f "${partial}"`;
}

/** Verify sha256 (+ size when known), chmod, atomic rename, write sha marker. */
export function buildRemoteVerifyCommand(
  version: string,
  platformKey: RemotePlatformKey,
  sha256: string,
  size?: number,
): string {
  const binary = remoteVersionLayout(version, platformKey).packagedRuntimeBinaryPath;
  const lines = [
    'set -eu',
    `FILE="${binary}"`,
    'if command -v sha256sum >/dev/null 2>&1; then',
    `  printf '%s  %s\\n' '${sha256}' "$FILE.partial" | sha256sum -c - >/dev/null`,
    'elif command -v shasum >/dev/null 2>&1; then',
    `  printf '%s  %s\\n' '${sha256}' "$FILE.partial" | shasum -a 256 -c - >/dev/null`,
    'else',
    '  echo "remote host has no sha256sum or shasum; cannot verify the runtime binary" >&2',
    '  exit 1',
    'fi',
  ];
  if (typeof size === 'number') {
    lines.push(`[ "$(wc -c < "$FILE.partial")" -eq ${size} ] || { echo "runtime binary size mismatch" >&2; exit 1; }`);
  }
  lines.push(
    'chmod 755 "$FILE.partial"',
    'mv -f "$FILE.partial" "$FILE"',
    `printf '%s\\n' '${sha256}' > "$FILE.sha256"`,
  );
  return lines.join('\n');
}

/** The launcher shim content. Reads `current-version` at exec time so the
 *  atomic flip in {@link buildRemoteActivateCommand} switches versions. */
export function buildRemoteLauncherShim(): string {
  const cairnlyHome = remoteCairnlyHome();
  const layout = remoteShellVersionLayout();
  return [
    '#!/usr/bin/env sh',
    'set -eu',
    `CAIRNLY_HOME="${cairnlyHome}"`,
    'ROOT="$CAIRNLY_HOME/runtime"',
    'IFS=" " read -r VERSION PLATFORM < "$ROOT/current-runtime"',
    `VERSION_ROOT="$ROOT/${layout.versionDir}"`,
    `unset ${PACKAGED_RUNTIME_ROUTING_ENV_KEYS.join(' ')}`,
    `exec env "${PACKAGED_RUNTIME_INSTALL_DIR_ENV_KEY}=$VERSION_ROOT/${layout.pyappInstallDir}" \\`,
    '  CAIRNLY_HOME="$CAIRNLY_HOME" \\',
    '  CAIRNLY_DATA_DIR="$CAIRNLY_HOME" \\',
    '  CAIRNLY_RUNTIME_HOME="$ROOT" \\',
    '  CAIRNLY_LOG_DIR="$CAIRNLY_HOME/logs" \\',
    '  CAIRNLY_RUNTIME_VERSION="$VERSION" \\',
    '  CAIRNLY_RUNTIME_PLATFORM_KEY="$PLATFORM" \\',
    '  CAIRNLY_RUNTIME_LOCATION="remote" \\',
    '  UV_CACHE_DIR="$ROOT/cache/uv" \\',
    `  "$VERSION_ROOT/${layout.packagedRuntimeBinaryPath}" "$@"`,
    '',
  ].join('\n');
}

/** Write version metadata + launcher shim atomically; clear a half-installed PyApp dir. */
export function buildRemoteConfigureCommand(
  version: string,
  platformKey: RemotePlatformKey,
): string {
  const root = remoteRuntimeRoot();
  const layout = remoteVersionLayout(version, platformKey);
  const command = variant.runtimeCommand;
  return [
    'set -eu',
    `ROOT="${root}"`,
    `VERSION_ROOT="${layout.versionRoot}"`,
    'mkdir -p "$ROOT/bin" "$VERSION_ROOT"',
    'rm -f "$ROOT/config.json" "$VERSION_ROOT/config.json"',
    // PyApp treats install-dir existence as "installed" — a leftover from a
    // failed prior attempt must go before warm-up, and must not be pre-created.
    `rm -rf "${layout.pyappInstallDir}"`,
    `cat > "$ROOT/bin/${command}.next" <<'__CAIRNLY_REMOTE_SHIM__'`,
    buildRemoteLauncherShim().trimEnd(),
    '__CAIRNLY_REMOTE_SHIM__',
    `chmod 755 "$ROOT/bin/${command}.next"`,
  ].join('\n');
}

/**
 * Warm-up invocation against an explicit version (NOT the shim — the flip to
 * `current-version` happens only after the new install proves healthy).
 */
export function buildRemoteWarmCommand(
  version: string,
  platformKey: RemotePlatformKey,
  action: 'version' | 'restore' | 'status',
): string {
  const cairnlyHome = remoteCairnlyHome();
  const root = remoteRuntimeRoot();
  const layout = remoteVersionLayout(version, platformKey);
  const userTimeZone = runtimeUserTimeZone();
  const invocation = action === 'version'
    ? '--version'
    : action === 'restore'
      ? 'self restore'
      : 'status --json';
  const invocationCommand = [
    `env "${PACKAGED_RUNTIME_INSTALL_DIR_ENV_KEY}=${layout.pyappInstallDir}"`,
    `CAIRNLY_HOME="${cairnlyHome}"`,
    `CAIRNLY_DATA_DIR="${cairnlyHome}"`,
    `CAIRNLY_RUNTIME_HOME="${root}"`,
    `CAIRNLY_LOG_DIR="${cairnlyHome}/logs"`,
    `CAIRNLY_RUNTIME_VERSION="${version}"`,
    `CAIRNLY_RUNTIME_PLATFORM_KEY="${platformKey}"`,
    'CAIRNLY_RUNTIME_LOCATION="remote"',
    ...(userTimeZone ? [`RUNTIME_USER_TIMEZONE=${shellQuote(userTimeZone)}`] : []),
    `UV_CACHE_DIR="${root}/cache/uv"`,
    `"${layout.packagedRuntimeBinaryPath}" ${invocation}`,
  ].join(' ');
  return `unset ${PACKAGED_RUNTIME_ROUTING_ENV_KEYS.join(' ')}; ${invocationCommand}`;
}

/**
 * Atomically publish one SSH activation pointer and its staged shim only after
 * the versioned launcher, PyApp environment, and manifest are ready.
 */
export function buildRemoteActivateCommand(version: string, platformKey: RemotePlatformKey): string {
  const root = remoteRuntimeRoot();
  const command = variant.runtimeCommand;
  return [
    'set -eu',
    `ROOT="${root}"`,
    `printf '%s %s\\n' '${version}' '${platformKey}' > "$ROOT/current-runtime.tmp"`,
    `printf '%s\\n' '${version}' > "$ROOT/current-version.tmp"`,
    'mv -f "$ROOT/current-runtime.tmp" "$ROOT/current-runtime"',
    `mv -f "$ROOT/bin/${command}.next" "$ROOT/bin/${command}"`,
    'mv -f "$ROOT/current-version.tmp" "$ROOT/current-version"',
  ].join('\n');
}

export function parseRemoteRuntimeStatusPayload(payload: string): RemoteRuntimeStatus {
  const status = JSON.parse(payload) as Record<string, unknown>;
  return {
    running: status.running === true,
    healthy: status.healthy === true,
    version: typeof status.version === 'string' ? status.version : undefined,
    variant: typeof status.variant === 'string' ? status.variant : undefined,
    capabilities: Array.isArray(status.remote_bootstrap_capabilities)
      ? status.remote_bootstrap_capabilities.filter(
        (capability): capability is string => typeof capability === 'string',
      )
      : [],
    protocolVersion: typeof status.remote_bootstrap_protocol_version === 'number'
      && Number.isInteger(status.remote_bootstrap_protocol_version)
      ? status.remote_bootstrap_protocol_version
      : undefined,
    installed: true,
    pid: typeof status.pid === 'number' ? status.pid : null,
    port: typeof status.port === 'number' ? status.port : null,
    lockPath: typeof status.lock_path === 'string' ? status.lock_path : null,
    statusCommandAvailable: true,
  };
}

/** Check if the runtime is installed and whether the scoped daemon is healthy. */
export async function checkRemoteRuntime(
  opts: SSHOpts & { userId?: string },
): Promise<RemoteRuntimeStatus> {
  const statusResult = await sshExecSafeAsync(
    opts,
    buildRuntimeStatusProbeCommand(opts.userId),
    15_000,
  );
  if (statusResult.ok && statusResult.stdout === REMOTE_RUNTIME_NOT_INSTALLED_MARKER) {
    return {
      running: false,
      healthy: false,
      capabilities: [],
      installed: false,
      statusCommandAvailable: false,
    };
  }

  if (!statusResult.ok || !statusResult.stdout) {
    return {
      running: false,
      healthy: false,
      capabilities: [],
      installed: true,
      statusCommandAvailable: false,
      error: statusResult.stderr || statusResult.stdout || 'Runtime status command is unavailable',
    };
  }

  try {
    return parseRemoteRuntimeStatusPayload(statusResult.stdout);
  } catch {
    return {
      running: false,
      healthy: false,
      capabilities: [],
      installed: true,
      statusCommandAvailable: false,
      error: 'Runtime status returned malformed JSON',
    };
  }
}

/**
 * Stop the runtime daemon on the remote (explicit user action — e.g.
 * "Disconnect" or recovery from an unhealthy daemon). Not invoked by
 * the bootstrap path; callers must opt into this destructive action.
 */
export async function stopRemoteRuntime(
  opts: SSHOpts & { userId?: string; forceStopTarget?: RemoteRuntimeForceStopTarget },
): Promise<BootstrapResult> {
  const stopResult = await sshExecSafeAsync(
    opts,
    buildRuntimeStopCommand(opts.userId, opts.forceStopTarget),
    45_000,
  );
  const payload = parseRemoteRuntimeCommandPayload([stopResult.stdout, stopResult.stderr].join('\n'));
  if (!stopResult.ok || payload?.ok === false || (opts.forceStopTarget && payload?.ok !== true)) {
    return {
      ok: false,
      error: stopResult.stderr || stopResult.stdout || 'Failed to stop remote runtime',
      phase: 'start',
      runtimeFailure: parseRemoteRuntimeFailurePayload(payload, {
        code: 'runtime_stop_failed', message: 'The remote runtime could not be stopped safely.', retryable: false,
      }),
    };
  }

  return { ok: true, runtimePort: -1 };
}

export const REQUIRED_REMOTE_BOOTSTRAP_CAPABILITIES = ['remote-up', 'stage-auth'] as const;
export const REQUIRED_REMOTE_BOOTSTRAP_PROTOCOL_VERSION = 2;

function requiredRuntimeVersion(): string | null {
  return resolveRequiredRuntimeVersion() || electron.app?.getVersion?.() || null;
}

export function needsRuntimeUpgrade(status: RemoteRuntimeStatus, requiredVersion: string | null): boolean {
  if (!status.installed || !status.statusCommandAvailable) return true;
  if (
    status.protocolVersion === undefined
    || status.protocolVersion < REQUIRED_REMOTE_BOOTSTRAP_PROTOCOL_VERSION
  ) return true;
  if (REQUIRED_REMOTE_BOOTSTRAP_CAPABILITIES.some(
    (capability) => !status.capabilities.includes(capability),
  )) return true;
  if (status.variant !== variant.variant) return true;
  if (!requiredVersion) return false;
  return status.version !== requiredVersion;
}

/** Build the runtime-start command with the Desktop user's current timezone. */
export function buildRemoteUpCommand(userId?: string): string {
  const userIdFlag = userId ? ` --user-id ${shellQuote(userId)}` : '';
  const userTimeZone = runtimeUserTimeZone();
  const timezoneEnv = userTimeZone
    ? `RUNTIME_USER_TIMEZONE=${shellQuote(userTimeZone)} `
    : '';
  return `${timezoneEnv}${remoteRuntimeLauncher()} remote-up --json${userIdFlag}`;
}

/** Stage auth and ensure the remote daemon with a single packaged CLI startup. */
export function buildRemoteConnectCommand(userId: string): string {
  const userTimeZone = runtimeUserTimeZone();
  const timezoneEnv = userTimeZone
    ? `RUNTIME_USER_TIMEZONE=${shellQuote(userTimeZone)} `
    : '';
  return `${timezoneEnv}${remoteRuntimeLauncher()} remote-connect --json --user-id ${shellQuote(userId)}`;
}

type RemoteRuntimeArtifact = {
  localPath: string | null;
  sha256: string;
  size?: number;
  url?: string;
  localFallback?: {
    destPath: string;
    manifest: RuntimeBinaryManifest;
  };
};

type LocalRemoteRuntimeArtifact = RemoteRuntimeArtifact & { localPath: string };

const localRuntimeArtifactMaterializations = new Map<
  string,
  Promise<LocalRemoteRuntimeArtifact>
>();

async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function runtimeArtifactMatches(
  filePath: string,
  expectedSha256: string,
  expectedSize?: number,
): Promise<boolean> {
  const stat = await fs.promises.stat(filePath).catch(() => null);
  if (!stat?.isFile()) return false;
  if (expectedSize !== undefined && stat.size !== expectedSize) return false;
  return (await sha256OfFile(filePath)) === expectedSha256.toLowerCase();
}

export async function validatedArtifactUrl(
  manifest: RuntimeBinaryManifest | null,
  platformKey: RemotePlatformKey,
  version: string,
  expectedSha256: string,
  expectedSize?: number,
): Promise<string | undefined> {
  try {
    const download = await resolveRuntimeBinaryDownloadEntry({
      manifest,
      platformKey,
      requiredRuntimeVersion: version,
    });
    if (!download || download.entry.sha256 !== expectedSha256.toLowerCase()) return undefined;
    if (
      expectedSize !== undefined
      && download.entry.size !== undefined
      && download.entry.size !== expectedSize
    ) return undefined;
    return download.entry.url;
  } catch {
    // URL staging is optional. The locally verified launcher remains the fallback.
    return undefined;
  }
}

export async function stageRemoteRuntimeArtifact(
  artifactUrl: string | undefined,
  operations: {
    download: (url: string) => Promise<SSHExecSafeResult>;
    copy: () => Promise<SSHExecSafeResult>;
  },
): Promise<{ result: SSHExecSafeResult; usedFallback: boolean }> {
  if (artifactUrl) {
    const direct = await operations.download(artifactUrl);
    if (direct.ok) return { result: direct, usedFallback: false };
  }
  return {
    result: await operations.copy(),
    usedFallback: Boolean(artifactUrl),
  };
}

/**
 * Ensure the launcher binary for the REMOTE platform exists on the local
 * machine: a locally staged binary (dev build or host==target), or a
 * verified download selected from the canonical runtime manifest into the
 * same version-scoped cache the local packaged flow uses.
 */
export async function ensureLocalRuntimeBinaryForPlatform(
  platformKey: RemotePlatformKey,
  version: string,
  onDownload?: (message: string) => void,
  resolvedArtifact?: RemoteRuntimeArtifact,
): Promise<LocalRemoteRuntimeArtifact> {
  const artifact = resolvedArtifact
    ?? await resolveRemoteRuntimeArtifactForPlatform(platformKey, version);
  if (artifact.localPath) return artifact as LocalRemoteRuntimeArtifact;

  const resolutionKey = `${version}:${platformKey}`;
  const existing = localRuntimeArtifactMaterializations.get(resolutionKey);
  if (existing) return existing;

  const pending = materializeLocalRuntimeBinaryForPlatform(
    platformKey,
    artifact,
    onDownload,
  );
  localRuntimeArtifactMaterializations.set(resolutionKey, pending);
  try {
    return await pending;
  } finally {
    if (localRuntimeArtifactMaterializations.get(resolutionKey) === pending) {
      localRuntimeArtifactMaterializations.delete(resolutionKey);
    }
  }
}

async function resolveRemoteRuntimeArtifactForPlatform(
  platformKey: RemotePlatformKey,
  version: string,
): Promise<RemoteRuntimeArtifact> {
  const override = process.env.CAIRNLY_REMOTE_RUNTIME_BINARY?.trim();
  if (override) {
    let stat;
    try {
      stat = await fs.promises.stat(override);
    } catch {
      throw new Error(`CAIRNLY_REMOTE_RUNTIME_BINARY points at a missing file: ${override}`);
    }
    return { localPath: override, sha256: await sha256OfFile(override), size: stat.size };
  }

  const cacheRoot = path.join(
    runtimeInstallRoot({ variant }),
    'runtime-bin-cache',
    version,
  );

  const [platform, arch] = platformKey.split('-') as [NodeJS.Platform, NodeJS.Architecture];
  const cachedResolved = resolveRuntimeBinary({
    platform,
    arch,
    env: {},
    packageRoot: cacheRoot,
    resourceRoot: null,
  });
  if (
    cachedResolved.exists
    && (!cachedResolved.manifest?.runtimeVersion
      || cachedResolved.manifest.runtimeVersion === version)
  ) {
    const cachedEntry = cachedResolved.manifestEntry;
    if (
      cachedEntry?.sha256
      && await runtimeArtifactMatches(cachedResolved.path, cachedEntry.sha256, cachedEntry.size)
    ) {
      const cachedStat = await fs.promises.stat(cachedResolved.path);
      return {
        localPath: cachedResolved.path,
        sha256: cachedEntry.sha256.toLowerCase(),
        size: cachedStat.size,
        url: await validatedArtifactUrl(
          cachedResolved.manifest,
          platformKey,
          version,
          cachedEntry.sha256,
          cachedStat.size,
        ),
      };
    }
  }

  const resolved = resolveRuntimeBinary({ platform, arch, env: {} });
  const manifestVersion = resolved.manifest?.runtimeVersion;
  if (manifestVersion && manifestVersion !== version) {
    throw new Error(
      `Bundled runtime binary manifest is for ${manifestVersion} but this client requires ${version}; `
      + 'remote provisioning would loop on a version mismatch.',
    );
  }

  if (resolved.exists) {
    const stat = await fs.promises.stat(resolved.path);
    const actualSha256 = await sha256OfFile(resolved.path);
    const expectedSha256 = resolved.manifestEntry?.sha256?.toLowerCase();
    if (expectedSha256 && actualSha256 !== expectedSha256) {
      throw new Error(
        `Bundled runtime binary integrity mismatch for ${platformKey}: expected ${expectedSha256}, got ${actualSha256}`,
      );
    }
    const artifact = {
      localPath: resolved.path,
      sha256: actualSha256,
      size: stat.size,
      url: await validatedArtifactUrl(
        resolved.manifest,
        platformKey,
        version,
        actualSha256,
        stat.size,
      ),
    };
    return artifact;
  }

  const download = await resolveRuntimeBinaryDownloadEntry({
    manifest: resolved.manifest,
    platformKey,
    requiredRuntimeVersion: version,
  });
  if (!download) {
    throw new Error(
      `No runtime binary is available for ${platformKey}: the packaged manifest has no canonical `
      + 'manifest pointer or downloadable entry, and no locally staged binary exists '
      + '(run `npm run build:runtime-binary` in dev).',
    );
  }

  const { entry } = download;
  const cacheBinDir = path.join(cacheRoot, RUNTIME_BINARY_DIR_NAME);
  const destPath = path.join(cacheBinDir, entry.path);
  const cached = await runtimeArtifactMatches(destPath, entry.sha256, entry.size);
  return {
    localPath: cached ? destPath : null,
    sha256: entry.sha256,
    size: entry.size,
    url: entry.url,
    localFallback: {
      destPath,
      manifest: download.manifest,
    },
  };
}

async function materializeLocalRuntimeBinaryForPlatform(
  platformKey: RemotePlatformKey,
  artifact: RemoteRuntimeArtifact,
  onDownload?: (message: string) => void,
): Promise<LocalRemoteRuntimeArtifact> {
  if (artifact.localPath) return artifact as LocalRemoteRuntimeArtifact;
  const fallback = artifact.localFallback;
  if (!fallback || !artifact.url) {
    throw new Error(`No local fallback is available for the ${platformKey} runtime binary`);
  }

  const cached = await runtimeArtifactMatches(
    fallback.destPath,
    artifact.sha256,
    artifact.size,
  );
  if (!cached) {
    onDownload?.(`Downloading the ${platformKey} runtime binary on this computer…`);
    await downloadRuntimeBinary({
      url: artifact.url,
      sha256: artifact.sha256,
      size: artifact.size,
      destPath: fallback.destPath,
    });
  }

  const cacheBinDir = path.dirname(fallback.destPath);
  await fs.promises.mkdir(cacheBinDir, { recursive: true });
  const manifestPath = path.join(cacheBinDir, RUNTIME_BINARY_MANIFEST_NAME);
  const partialManifestPath = `${manifestPath}.${platformKey}.partial`;
  await fs.promises.writeFile(
    partialManifestPath,
    `${JSON.stringify(fallback.manifest, null, 2)}\n`,
  );
  await fs.promises.rename(partialManifestPath, manifestPath);
  return { ...artifact, localPath: fallback.destPath };
}

function toRuntimeCommandResult(result: SSHExecSafeResult): { status: number | null; stdout: string; stderr: string } {
  return { status: result.ok ? 0 : 1, stdout: result.stdout, stderr: result.stderr };
}

function installFailure(error: string, fallback: string): BootstrapResult {
  return { ok: false, error: error || fallback, phase: 'install' };
}

/**
 * Provision the PyApp runtime launcher on the remote:
 * detect platform → resolve trusted manifest metadata → reuse the remote cache
 * or download directly on the remote → lazily materialize a local fallback and
 * stream it over SSH only when needed → verify sha256 remotely → write metadata
 * + shim → warm (with `self restore` repair) → atomically flip activation.
 *
 * A failure at any step leaves the previously active version untouched.
 */
export async function installRemoteRuntimePybinary(
  opts: SSHOpts,
  hooks: {
    onProgress?: RemoteBootstrapProgressListener;
    platformProbe?: Extract<RemotePlatformProbe, { ok: true }>;
  } = {},
): Promise<BootstrapResult> {
  const emit = (phase: RemoteBootstrapPhase, message: string): void => {
    hooks.onProgress?.({ phase, message });
  };

  const version = requiredRuntimeVersion();
  if (!version) {
    return installFailure('Required runtime version is not available; cannot bootstrap remote runtime', '');
  }

  if (!hooks.platformProbe) {
    emit('detecting_platform', 'Detecting the remote platform…');
  }
  const probe = hooks.platformProbe ?? await probeRemotePlatform(opts);
  if (!probe.ok) {
    return installFailure(probe.detail, 'Unsupported remote platform');
  }

  emit('resolving_artifact', `Resolving the runtime binary for ${probe.platformKey}…`);
  let artifact: RemoteRuntimeArtifact;
  try {
    artifact = await resolveRemoteRuntimeArtifactForPlatform(probe.platformKey, version);
  } catch (error) {
    return installFailure(error instanceof Error ? error.message : String(error), 'Failed to resolve the runtime binary');
  }

  const marker = await sshExecSafeAsync(
    opts,
    buildRemoteBinaryCheckCommand(version, probe.platformKey),
    15_000,
  );
  const alreadyStaged = marker.ok && marker.stdout.trim() === artifact.sha256;

  if (!alreadyStaged) {
    const downloadStageId = randomUUID().replaceAll('-', '');
    let transfer: Awaited<ReturnType<typeof stageRemoteRuntimeArtifact>>;
    try {
      transfer = await stageRemoteRuntimeArtifact(artifact.url, {
        download: async (url) => {
          emit('downloading_binary', 'Downloading the runtime binary on the remote host…');
          const download = await sshExecSafeAsync(
            opts,
            buildRemoteDownloadCommand(version, probe.platformKey, url, downloadStageId),
            600_000,
          );
          if (!download.ok) {
            await sshExecSafeAsync(
              opts,
              buildRemoteDiscardDownloadCommand(version, probe.platformKey, downloadStageId),
              15_000,
            );
            return download;
          }
          const promotion = await sshExecSafeAsync(
            opts,
            buildRemotePromoteDownloadCommand(version, probe.platformKey, downloadStageId),
            15_000,
          );
          if (!promotion.ok) {
            await sshExecSafeAsync(
              opts,
              buildRemoteDiscardDownloadCommand(version, probe.platformKey, downloadStageId),
              15_000,
            );
          }
          return promotion;
        },
        copy: async () => {
          const localArtifact = await ensureLocalRuntimeBinaryForPlatform(
            probe.platformKey,
            version,
            (message) => emit('downloading_binary', message),
            artifact,
          );
          emit('transferring_binary', artifact.url
            ? 'Remote download was unavailable; copying the runtime binary over SSH…'
            : 'Copying the runtime binary to the remote host…');
          return sshExecWithBinaryInput(
            opts,
            buildRemoteStageCommand(version, probe.platformKey),
            fs.createReadStream(localArtifact.localPath),
            600_000,
          );
        },
      });
    } catch (error) {
      return installFailure(
        error instanceof Error ? error.message : String(error),
        'Failed to prepare the runtime binary for SSH copy',
      );
    }
    if (!transfer.result.ok) {
      return installFailure(
        transfer.result.stderr || transfer.result.stdout,
        'Failed to copy the runtime binary to the remote host',
      );
    }

    emit('verifying_binary', 'Verifying the staged runtime binary…');
    const verify = await sshExecSafeAsync(
      opts,
      buildRemoteVerifyCommand(version, probe.platformKey, artifact.sha256, artifact.size),
      60_000,
    );
    if (!verify.ok) {
      return installFailure(verify.stderr || verify.stdout, 'Runtime binary verification failed on the remote host');
    }
  }

  emit('configuring', 'Writing the runtime launcher metadata…');
  const configure = await sshExecSafeAsync(
    opts,
    buildRemoteConfigureCommand(version, probe.platformKey),
    30_000,
  );
  if (!configure.ok) {
    return installFailure(configure.stderr || configure.stdout, 'Failed to write the remote runtime launcher');
  }

  emit('warming_runtime', 'Installing the runtime on the remote host (the first run can take a few minutes)…');
  try {
    await warmPackagedRuntimeAssets({
      env: {},
      runVersionCommand: async (timeoutMs) =>
        toRuntimeCommandResult(await sshExecSafeAsync(
          opts,
          buildRemoteWarmCommand(version, probe.platformKey, 'version'),
          timeoutMs,
        )),
      runRestoreCommand: async (timeoutMs) =>
        toRuntimeCommandResult(await sshExecSafeAsync(
          opts,
          buildRemoteWarmCommand(version, probe.platformKey, 'restore'),
          timeoutMs,
        )),
      onEvent: (event) => {
        if (event.type === 'restoring') {
          emit('warming_runtime', 'Repairing the remote runtime install (self restore)…');
        } else if (event.type === 'retrying_after_restore') {
          emit('warming_runtime', 'Retrying the remote runtime warm-up…');
        }
      },
    });
  } catch (error) {
    return installFailure(error instanceof Error ? error.message : String(error), 'Remote runtime warm-up failed');
  }

  const stagedStatusResult = await sshExecSafeAsync(
    opts,
    buildRemoteWarmCommand(version, probe.platformKey, 'status'),
    30_000,
  );
  if (!stagedStatusResult.ok || !stagedStatusResult.stdout) {
    return installFailure(
      stagedStatusResult.stderr || stagedStatusResult.stdout,
      'Staged remote runtime compatibility check failed',
    );
  }
  try {
    const stagedStatus = parseRemoteRuntimeStatusPayload(stagedStatusResult.stdout);
    if (needsRuntimeUpgrade(stagedStatus, version)) {
      return installFailure(
        `Staged remote runtime does not satisfy bootstrap protocol ${REQUIRED_REMOTE_BOOTSTRAP_PROTOCOL_VERSION}`,
        '',
      );
    }
  } catch {
    return installFailure(
      'Staged remote runtime returned malformed compatibility status',
      '',
    );
  }

  const activate = await sshExecSafeAsync(
    opts,
    buildRemoteActivateCommand(version, probe.platformKey),
    30_000,
  );
  if (!activate.ok) {
    return installFailure(activate.stderr || activate.stdout, 'Failed to activate the remote runtime version');
  }

  return { ok: true, runtimePort: -1 };
}

/**
 * Ensure a healthy daemon is running on the remote and return its port.
 *
 * Delegates to ``cairnly-local-runtime remote-up --json`` on the remote
 * (added in 1A.5). One CLI call replaces the prior dance of checking
 * status, conditionally killing an unhealthy daemon, spawning a new
 * one, and polling for healthy.
 *
 * Crucially **non-destructive**: if the remote daemon is running but
 * unhealthy, ``remote-up`` returns a non-zero error rather than
 * killing it. Background agent work in progress is preserved; the
 * caller (desktop) decides whether to wait, retry, or call ``stop``
 * explicitly.
 */
export async function startRemoteRuntime(
  opts: SSHOpts & { userId?: string },
): Promise<BootstrapResult> {
  const cmd = buildRemoteUpCommand(opts.userId);

  const result = await sshExecSafeAsync(opts, cmd, 60_000);

  // Try to parse the output as JSON whether the exit code was 0 or
  // non-zero — remote-up emits a structured payload either way.
  const stream = result.stdout || result.stderr || '';
  const payload = parseRemoteRuntimeCommandPayload(stream);

  if (!result.ok || (payload && payload.ok === false)) {
    const message =
      (payload && (payload.message || payload.error)) ||
      result.stderr ||
      'remote-up failed';
    const runtimeFailure = parseRemoteRuntimeFailurePayload(payload, {
      code: 'remote_up_failed',
      message: typeof message === 'string' ? message : 'Remote runtime failed to start.',
      retryable: true,
    });
    const runtimeDiagnostics = parseRemoteRuntimeDiagnostics(payload);
    return {
      ok: false,
      error: typeof message === 'string' ? message : JSON.stringify(message),
      phase: 'start',
      runtimeFailure,
      ...(runtimeDiagnostics.length > 0 ? { runtimeDiagnostics } : {}),
    };
  }

  if (
    !payload
    || typeof payload.port !== 'number'
    || typeof payload.pid !== 'number'
    || typeof payload.token !== 'string'
    || payload.token.length === 0
  ) {
    return {
      ok: false,
      error: 'remote-up returned a payload without a transport-auth token',
      phase: 'start',
    };
  }

  return {
    ok: true,
    version: typeof payload.version === 'string' ? payload.version : undefined,
    alreadyRunning: payload.already_running === true,
    runtimePort: payload.port,
    runtimeTransportToken: payload.token,
  };
}

/** Stage the Desktop session and ensure the daemon in one remote CLI process. */
export async function connectRemoteRuntime(
  opts: SSHOpts & { userId: string; sessionToken: string },
): Promise<BootstrapResult> {
  const result = await sshExecWithBinaryInput(
    opts,
    buildRemoteConnectCommand(opts.userId),
    opts.sessionToken,
    120_000,
    1024 * 1024,
  );
  const combinedOutput = [result.stdout, result.stderr].filter(Boolean).join('\n');
  const payload = parseRemoteRuntimeCommandPayload(combinedOutput);
  const authWasStaged = result.stdout
    .split(/\r?\n/)
    .some((line) => {
      const candidate = parseRemoteRuntimeCommandPayload(line);
      return candidate?.ok === true && candidate.reloaded !== undefined;
    });

  if (!result.ok || (payload && payload.ok === false)) {
    const message =
      (payload && (payload.message || payload.error))
      || result.stderr
      || 'remote-connect failed';
    const phase: BootstrapFailurePhase = authWasStaged ? 'start' : 'auth';
    const runtimeFailure = parseRemoteRuntimeFailurePayload(payload, {
      code: authWasStaged ? 'remote_up_failed' : 'auth_stage_failed',
      message: typeof message === 'string' ? message : 'Remote runtime failed to connect.',
      retryable: true,
    });
    const runtimeDiagnostics = parseRemoteRuntimeDiagnostics(payload);
    return {
      ok: false,
      error: typeof message === 'string' ? message : JSON.stringify(message),
      phase,
      runtimeFailure,
      ...(runtimeDiagnostics.length > 0 ? { runtimeDiagnostics } : {}),
    };
  }

  if (
    !payload
    || typeof payload.port !== 'number'
    || typeof payload.pid !== 'number'
    || typeof payload.token !== 'string'
    || payload.token.length === 0
  ) {
    return {
      ok: false,
      error: 'remote-connect returned a payload without a transport-auth token',
      phase: authWasStaged ? 'start' : 'auth',
    };
  }

  return {
    ok: true,
    version: typeof payload.version === 'string' ? payload.version : undefined,
    alreadyRunning: payload.already_running === true,
    runtimePort: payload.port,
    runtimeTransportToken: payload.token,
  };
}

/**
 * Persist the desktop's opaque session into the remote user-scoped runtime.
 *
 * The credential is sent only over SSH stdin. It is deliberately absent from
 * the command line, captured output, progress events, and persisted desktop
 * workspace configuration.
 */
export async function stageRemoteRuntimeAuth(
  opts: SSHOpts & { userId: string; sessionToken: string },
): Promise<
  | { ok: true }
  | {
      ok: false;
      error: string;
      runtimeFailure: RemoteRuntimeBootstrapFailure;
      runtimeDiagnostics?: RemoteRuntimeDiagnostic[];
    }
> {
  if (Buffer.byteLength(opts.sessionToken, 'utf-8') > MAX_STAGED_SESSION_TOKEN_BYTES) {
    const error = 'Local runtime session token is unexpectedly large.';
    return {
      ok: false,
      error,
      runtimeFailure: {
        code: 'session_token_too_large',
        message: error,
        retryable: false,
      },
    };
  }

  const cmd = [
    remoteRuntimeLauncher(),
    'stage-auth',
    '--json',
    '--user-id',
    shellQuote(opts.userId),
  ].join(' ');
  const result = await sshExecWithBinaryInput(
    opts,
    cmd,
    opts.sessionToken,
    30_000,
    1024 * 1024,
  );

  const stream = result.stdout || result.stderr || '';
  const payload = parseRemoteRuntimeCommandPayload(stream);

  if (!result.ok || payload?.ok !== true) {
    const message = payload?.message || payload?.error || result.stderr || 'stage-auth failed';
    const runtimeFailure = parseRemoteRuntimeFailurePayload(payload, {
      code: 'auth_stage_failed',
      message: typeof message === 'string' ? message : 'Remote runtime authentication failed.',
      retryable: true,
    });
    const runtimeDiagnostics = parseRemoteRuntimeDiagnostics(payload);
    return {
      ok: false,
      error: typeof message === 'string' ? message : JSON.stringify(message),
      runtimeFailure,
      ...(runtimeDiagnostics.length > 0 ? { runtimeDiagnostics } : {}),
    };
  }
  return { ok: true };
}

/**
 * Full bootstrap: ensure the PyApp runtime is installed, then call
 * ``remote-up``.
 *
 * Runtime's ``remote-up`` owns release handover, start and readiness.
 * It uses the same verified upgrade preparation as local ``ensure``; staging
 * auth into a live daemon does not complete that handover. An unhealthy probe
 * alone never authorizes termination. A current running-but-unhealthy daemon
 * remains available for retry or an explicit stop.
 *
 * Returns the discovered remote runtime port on success.
 */
export async function bootstrapRemoteRuntime(opts: {
  host: string;
  user: string;
  sshPort?: number;
  userId?: string;
  sessionToken?: string;
  identityFile?: string;
  configAlias?: string;
  onProgress?: RemoteBootstrapProgressListener;
}): Promise<RemoteBootstrapResult> {
  const sshOpts: SSHOpts = {
    host: opts.host,
    user: opts.user,
    sshPort: opts.sshPort,
    identityFile: opts.identityFile,
    configAlias: opts.configAlias,
  };
  const emit = (phase: RemoteBootstrapPhase, message: string): void => {
    opts.onProgress?.({ phase, message });
  };

  // Step 1: classify the host even when the installed launcher is current.
  // Workspace registration needs the remote platform and shell; deriving
  // either from Electron would describe the client machine instead.
  emit('detecting_platform', 'Detecting the remote platform…');
  const platformProbe = await probeRemotePlatform(sshOpts);
  if (!platformProbe.ok) {
    if (platformProbe.detail.includes(SSH_PYTHON_UNAVAILABLE)) {
      return {
        ok: false, error: platformProbe.detail, phase: 'check',
        runtimeFailure: {
          code: 'remote_python_unavailable',
          message: 'The host needs Python 3.6 or newer, or a working installed Cairnly runtime.',
          retryable: false,
        },
      };
    }
    return { ok: false, error: platformProbe.detail, phase: 'check' };
  }

  // Step 2: ensure the launcher is installed on the remote.
  emit('checking', 'Checking the remote runtime…');
  const status = await checkRemoteRuntime({ ...sshOpts, userId: opts.userId });
  let supportsCombinedConnect = status.capabilities.includes('remote-connect');
  if (needsRuntimeUpgrade(status, requiredRuntimeVersion())) {
    const installResult = await installRemoteRuntimePybinary(sshOpts, {
      onProgress: opts.onProgress,
      platformProbe,
    });
    if (!installResult.ok) return installResult;
    supportsCombinedConnect = true;
  }

  // Step 3: new runtimes stage auth and ensure the daemon in one CLI process,
  // avoiding a second expensive PyApp startup. Older compatible runtimes keep
  // the two-command path until the next version upgrade stages this capability.
  let result: BootstrapResult;
  if (opts.userId && opts.sessionToken && supportsCombinedConnect) {
    emit('authenticating', 'Authenticating and starting the remote runtime…');
    result = await connectRemoteRuntime({
      ...sshOpts,
      userId: opts.userId,
      sessionToken: opts.sessionToken,
    });
  } else {
    // Stage the local authenticated session into the exact user scope that
    // remote-up will use. SSH stdin keeps the token out of argv and logs.
    if (opts.userId && opts.sessionToken) {
      emit('authenticating', 'Authenticating the remote runtime…');
      const authResult = await stageRemoteRuntimeAuth({
        ...sshOpts,
        userId: opts.userId,
        sessionToken: opts.sessionToken,
      });
      if (!authResult.ok) {
        return {
          ok: false,
          error: authResult.error,
          phase: 'auth',
          runtimeFailure: authResult.runtimeFailure,
          runtimeDiagnostics: authResult.runtimeDiagnostics,
        };
      }
    }

    // Ensure a healthy daemon and return its port. `remote-up` is idempotent:
    // repeat calls against an already-running healthy daemon reuse its port.
    emit('starting', 'Starting the remote runtime…');
    result = await startRemoteRuntime({ ...sshOpts, userId: opts.userId });
  }
  if (result.ok) emit('ready', 'Remote runtime is ready.');
  if (!result.ok) return result;

  return {
    ...result,
    platform: platformProbe.platform,
    shell: platformProbe.shell,
  };
}
