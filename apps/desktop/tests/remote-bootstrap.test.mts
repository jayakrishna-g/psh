import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import test, { mock } from 'node:test';
import { sshCommands } from '../src/main/ssh/sessions.ts';

import {
  PACKAGED_RUNTIME_INSTALL_DIR_ENV_KEY,
  packagedRuntimeInstallDir,
  runtimeInstallRoot,
  runtimeVersionDir,
  variant,
} from 'cairnly-runtime-bindings/node';
import {
  bootstrapRemoteRuntime,
  buildRemoteActivateCommand,
  buildRemoteBinaryCheckCommand,
  buildRemoteConfigureCommand,
  buildRemoteConnectCommand,
  buildRemoteDiscardDownloadCommand,
  buildRemoteDownloadCommand,
  buildRemoteLauncherShim,
  buildRemotePromoteDownloadCommand,
  buildRemoteStageCommand,
  buildRemoteUpCommand,
  buildRemoteVerifyCommand,
  buildRemoteWarmCommand,
  buildRuntimeStatusCommand,
  buildRuntimeStatusProbeCommand,
  buildRuntimeStopCommand,
  connectRemoteRuntime,
  needsRuntimeUpgrade,
  parseRemoteRuntimeCommandPayload,
  parseRemoteRuntimeDiagnostics,
  parseRemoteRuntimeFailurePayload,
  parseRemoteRuntimeStatusPayload,
  REMOTE_RUNTIME_NOT_INSTALLED_MARKER,
  REQUIRED_REMOTE_BOOTSTRAP_CAPABILITIES,
  REQUIRED_REMOTE_BOOTSTRAP_PROTOCOL_VERSION,
  runtimeArtifactMatches,
  stageRemoteRuntimeArtifact,
  validatedArtifactUrl,
} from '../src/main/ssh/bootstrap.ts';

const REMOTE_PLATFORM = 'linux-x64' as const;
const PACKAGED_ROUTING_ENV_KEYS = [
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

function expectedRemoteRuntimeRoot(): string {
  return `$HOME/.${variant.dataDir}/runtime`;
}

function expectedRemoteVersionRoot(version: string): string {
  return `${expectedRemoteRuntimeRoot()}/versions/${version}`;
}

function relativeToLocalRuntimeRoot(value: string): string {
  return relative(runtimeInstallRoot({ variant }), value).split(sep).join('/');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function assertPosixShellClean(script: string, label: string): void {
  if (process.platform === 'win32') return;
  const result = spawnSync('sh', ['-n'], { input: script, encoding: 'utf-8' });
  assert.equal(result.status, 0, `${label} must be POSIX-clean: ${result.stderr}`);
}

async function withFakeSsh<T>(script: string, run: () => Promise<T>): Promise<T> {
  const command = mock.method(sshCommands, 'run', async (_identity, value, options = {}) => {
    const result = spawnSync('sh', ['-c', `set -eu\n${script}`, 'sh', value], {
      input: options.input as string | Buffer | undefined,
      encoding: 'utf8',
    });
    return { ok: result.status === 0, stdout: result.stdout.trim(), stderr: result.stderr.trim(), exitCode: result.status ?? 1 };
  });
  try {
    return await run();
  } finally {
    command.mock.restore();
  }
}

test('buildRuntimeStatusCommand includes --json and scoped user id', () => {
  assert.equal(
    buildRuntimeStatusCommand('desktop-user'),
    `${expectedRemoteRuntimeRoot()}/bin/${variant.runtimeCommand} status --json --user-id 'desktop-user'`,
  );
});

test('missing remote Python is a terminal prerequisite failure, not a network retry', async (t) => {
  t.mock.method(sshCommands, 'run', async () => ({
    ok: false, stdout: '', stderr: 'CAIRNLY_SSH_PYTHON_UNAVAILABLE: Install Python 3.', exitCode: 78,
  }));
  const result = await bootstrapRemoteRuntime({ host: 'example', user: 'alice' });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.runtimeFailure?.code, 'remote_python_unavailable');
  assert.equal(result.runtimeFailure?.retryable, false);
});

test('runtime status probe checks installation and status in one remote command', () => {
  const command = buildRuntimeStatusProbeCommand('desktop-user');

  assert.match(command, /test -x/);
  assert.match(command, /test -s/);
  assert.match(command, /status --json --user-id 'desktop-user'/);
  assert.match(command, new RegExp(REMOTE_RUNTIME_NOT_INSTALLED_MARKER));
  assertPosixShellClean(command, 'runtime status probe');
});

test('buildRuntimeStopCommand includes scoped user id when provided', () => {
  assert.equal(
    buildRuntimeStopCommand('desktop-user'),
    `${expectedRemoteRuntimeRoot()}/bin/${variant.runtimeCommand} stop --user-id 'desktop-user'`,
  );
});

test('force stop carries the exact process identity without exposing session credentials', () => {
  const command = buildRuntimeStopCommand('desktop-user', { pid: 321, processStartedAt: 123.5 });
  assert.match(command, /stop --user-id 'desktop-user' --json --force --expected-pid 321 --expected-started-at 123\.5$/);
  assert.throws(() => buildRuntimeStopCommand(undefined, { pid: 321, processStartedAt: 123.5 }), /user/i);
  const failure = parseRemoteRuntimeFailurePayload({
    error: 'runtime_stop_failed', message: 'Previous Runtime survived',
    details: { force_stop_target: { pid: 321, process_started_at: 123.5, token: 'secret' } },
  }, { code: 'unknown', message: 'unknown', retryable: false });
  assert.deepEqual(failure.forceStopTarget, { pid: 321, processStartedAt: 123.5 });
  assert.ok(!JSON.stringify(failure).includes('secret'));
  const unverified = parseRemoteRuntimeFailurePayload({
    error: 'runtime_stop_failed', details: { force_stop_target: { pid: 321 } },
  }, { code: 'unknown', message: 'unknown', retryable: false });
  assert.equal(unverified.forceStopTarget, undefined);
});

test('permission-denied stop failures never offer a force operation that cannot work', () => {
  const failure = parseRemoteRuntimeFailurePayload({
    error: 'runtime_stop_failed', message: 'Permission denied',
    details: { reason: 'permission_denied', force_stop_target: { pid: 321, process_started_at: 123.5 } },
  }, { code: 'unknown', message: 'unknown', retryable: false });
  assert.equal(failure.code, 'runtime_stop_failed');
  assert.equal(failure.message, 'Permission denied');
  assert.equal(failure.forceStopTarget, undefined);
});

test('remote runtime CLI failures preserve readiness code, retryability, and request id', () => {
  assert.deepEqual(
    parseRemoteRuntimeFailurePayload({
      error: 'migration_failed_terminal',
      message: 'Runtime data migration failed.',
      retryable: false,
      request_id: 'request-123',
      details: { last_error: 'must stay in main/runtime diagnostics' },
    }, {
      code: 'remote_up_failed',
      message: 'Remote runtime failed to start.',
      retryable: true,
    }),
    {
      code: 'migration_failed_terminal',
      message: 'Runtime data migration failed.',
      retryable: false,
      requestId: 'request-123',
    },
  );
});

test('remote runtime diagnostics accept known logs, redact credentials, and bound tails', () => {
  const secret = 'opaque-session-token-that-must-not-be-logged';
  const diagnostics = parseRemoteRuntimeDiagnostics({
    runtime_diagnostics: [
      {
        source: 'runtime.log',
        content: `Authorization: Bearer ${secret}\nruntime failed`,
        truncated: false,
        size_bytes: 58,
      },
      {
        source: 'server.log',
        content: `${'x'.repeat(40 * 1024)}\nsession_token=${secret}`,
        truncated: false,
      },
      { source: '../../etc/passwd', content: 'must be ignored' },
      { source: 'runtime.log', content: 'duplicate must be ignored' },
    ],
  });

  assert.deepEqual(diagnostics.map((item) => item.source), ['runtime.log', 'server.log']);
  assert.equal(diagnostics[0]?.content, 'Authorization: [redacted]\nruntime failed');
  assert.equal(diagnostics[0]?.sizeBytes, 58);
  assert.equal(diagnostics[0]?.truncated, false);
  assert.equal(diagnostics[1]?.truncated, true);
  assert.ok(Buffer.byteLength(diagnostics[1]?.content ?? '') <= 32 * 1024);
  assert.doesNotMatch(JSON.stringify(diagnostics), new RegExp(secret));
});

test('remote runtime command payload accepts a final JSON line after SSH warnings', () => {
  assert.deepEqual(
    parseRemoteRuntimeCommandPayload([
      'Warning: Permanently added host to known hosts.',
      '{"ok":false,"error":"runtime_failed"}',
    ].join('\n')),
    { ok: false, error: 'runtime_failed' },
  );
  assert.equal(parseRemoteRuntimeCommandPayload('warning only'), null);
  assert.equal(parseRemoteRuntimeCommandPayload('[{"ok":false}]'), null);
});

test('remote versioned paths match the local runtime-bindings layout contract', () => {
  const options = {
    variant,
    clientName: 'Cairnly Desktop',
    clientVersion: '1.2.3',
    requiredRuntimeVersion: '1.2.3',
    platformKey: REMOTE_PLATFORM,
  };

  assert.equal(relativeToLocalRuntimeRoot(runtimeVersionDir(options)), 'versions/1.2.3');
  assert.equal(
    relativeToLocalRuntimeRoot(packagedRuntimeInstallDir(options)),
    `versions/1.2.3/pyapp/${REMOTE_PLATFORM}/pyapp`,
  );
});

test('binary check hashes the installed launcher instead of trusting its marker', () => {
  const command = buildRemoteBinaryCheckCommand('1.2.3', REMOTE_PLATFORM);
  const binary = `${expectedRemoteVersionRoot('1.2.3')}/packaged/${REMOTE_PLATFORM}/runtime`;
  assert.match(command, new RegExp(`FILE="${escapeRegExp(binary)}"`));
  assert.match(command, /test -x "\$FILE" \|\| exit 0/);
  assert.match(command, /sha256sum "\$FILE"/);
  assert.match(command, /shasum -a 256 "\$FILE"/);
  assert.doesNotMatch(command, /\.sha256/);
  assertPosixShellClean(command, 'binary check command');
});

test('stage command creates the version dir and streams to a .partial file', () => {
  const command = buildRemoteStageCommand('1.2.3', REMOTE_PLATFORM);
  const dir = `${expectedRemoteVersionRoot('1.2.3')}/packaged/${REMOTE_PLATFORM}`;
  assert.equal(command, `mkdir -p "${dir}" && cat > "${dir}/runtime.partial"`);
});

test('remote download stages a shell-quoted manifest URL with curl and wget fallbacks', () => {
  const url = "https://artifacts.example.test/runtime?token=a'b$(touch /tmp/not-executed)";
  const command = buildRemoteDownloadCommand('1.2.3', REMOTE_PLATFORM, url, 'attempt_123');
  const dir = `${expectedRemoteVersionRoot('1.2.3')}/packaged/${REMOTE_PLATFORM}`;
  assert.match(command, new RegExp(`PARTIAL="${escapeRegExp(dir)}/runtime\\.download-attempt_123\\.partial"`));
  assert.match(command, new RegExp(`mkdir -p "${escapeRegExp(dir)}"`));
  assert.match(command, /command -v curl/);
  assert.match(command, /--fail --location/);
  assert.match(command, /--connect-timeout 20 --max-time 540/);
  assert.match(command, /--proto '=http,https' --proto-redir '=http,https'/);
  assert.match(command, /--output "\$PARTIAL"/);
  assert.match(command, /command -v wget/);
  assert.match(command, /-T 20 -t 3 -O "\$PARTIAL"/);
  assert.ok(command.includes("'https://artifacts.example.test/runtime?token=a'\\''b$(touch /tmp/not-executed)'"));
  assert.doesNotMatch(command, /(?:curl|wget)[^\n]*runtime"$/);
  assertPosixShellClean(command, 'remote download command');
});

test('direct downloads are promoted only by a separate command after completion', () => {
  const command = buildRemotePromoteDownloadCommand(
    '1.2.3',
    REMOTE_PLATFORM,
    'attempt_123',
  );
  const dir = `${expectedRemoteVersionRoot('1.2.3')}/packaged/${REMOTE_PLATFORM}`;
  assert.match(command, new RegExp(`FILE="${escapeRegExp(dir)}/runtime"`));
  assert.match(command, new RegExp(`PARTIAL="${escapeRegExp(dir)}/runtime\\.download-attempt_123\\.partial"`));
  assert.match(command, /test -f "\$PARTIAL"/);
  assert.match(command, /mv -f "\$PARTIAL" "\$FILE\.partial"/);
  assertPosixShellClean(command, 'direct download promotion command');
  assert.throws(
    () => buildRemoteDownloadCommand(
      '1.2.3',
      REMOTE_PLATFORM,
      'https://artifacts.example.test/runtime',
      '../shared',
    ),
    /Invalid remote runtime download stage id/,
  );
  assert.equal(
    buildRemoteDiscardDownloadCommand('1.2.3', REMOTE_PLATFORM, 'attempt_123'),
    `rm -f "${dir}/runtime.download-attempt_123.partial"`,
  );
  assert.throws(
    () => buildRemoteDiscardDownloadCommand('1.2.3', REMOTE_PLATFORM, '../shared'),
    /Invalid remote runtime download stage id/,
  );
});

test('validated artifact URLs must match the locally verified checksum and size', async () => {
  const sha256 = 'ab'.repeat(32);
  const url = 'https://artifacts.example.test/runtime';
  const manifest = {
    schemaVersion: 1,
    runtimeVersion: '1.2.3',
    platforms: {
      [REMOTE_PLATFORM]: {
        path: `${REMOTE_PLATFORM}/cairnly-local-runtime`,
        url,
        sha256,
        size: 4096,
      },
    },
  };
  assert.equal(
    await validatedArtifactUrl(manifest, REMOTE_PLATFORM, '1.2.3', sha256, 4096),
    url,
  );
  assert.equal(
    await validatedArtifactUrl(manifest, REMOTE_PLATFORM, '1.2.3', 'cd'.repeat(32), 4096),
    undefined,
  );
  assert.equal(
    await validatedArtifactUrl(manifest, REMOTE_PLATFORM, '1.2.3', sha256, 2048),
    undefined,
  );
  assert.equal(
    await validatedArtifactUrl(manifest, REMOTE_PLATFORM, '2.0.0', sha256, 4096),
    undefined,
  );
});

test('runtime artifact staging falls back to SSH copy only when direct download fails', async () => {
  const ok = { ok: true, stdout: '', stderr: '' };
  const failed = { ok: false, stdout: '', stderr: 'remote download failed' };
  let downloads = 0;
  let copies = 0;
  const direct = await stageRemoteRuntimeArtifact('https://artifacts.example.test/runtime', {
    download: async () => {
      downloads += 1;
      return ok;
    },
    copy: async () => {
      copies += 1;
      return ok;
    },
  });
  assert.deepEqual(direct, { result: ok, usedFallback: false });
  assert.equal(downloads, 1);
  assert.equal(copies, 0);

  const fallback = await stageRemoteRuntimeArtifact('https://artifacts.example.test/runtime', {
    download: async () => {
      downloads += 1;
      return failed;
    },
    copy: async () => {
      copies += 1;
      return ok;
    },
  });
  assert.deepEqual(fallback, { result: ok, usedFallback: true });
  assert.equal(downloads, 2);
  assert.equal(copies, 1);

  await stageRemoteRuntimeArtifact(undefined, {
    download: async () => {
      downloads += 1;
      return ok;
    },
    copy: async () => {
      copies += 1;
      return ok;
    },
  });
  assert.equal(downloads, 2);
  assert.equal(copies, 2);
});

test('verify command checks sha256 (with shasum fallback), size, and installs atomically', () => {
  const command = buildRemoteVerifyCommand('1.2.3', REMOTE_PLATFORM, 'abc123', 4096);
  assert.match(command, /^set -eu/m);
  assert.match(command, /sha256sum -c -/);
  assert.match(command, /shasum -a 256 -c -/);
  assert.match(command, /'abc123'/);
  assert.match(command, /wc -c < "\$FILE\.partial".*-eq 4096/);
  assert.match(command, /chmod 755 "\$FILE\.partial"/);
  assert.match(command, /mv -f "\$FILE\.partial" "\$FILE"/);
  assert.match(command, /> "\$FILE\.sha256"/);
  // Fails closed when no checksum tool exists.
  assert.match(command, /no sha256sum or shasum/);
  assertPosixShellClean(command, 'verify command');
});

test('verify command skips the size gate when size is unknown', () => {
  const command = buildRemoteVerifyCommand('1.2.3', REMOTE_PLATFORM, 'abc123');
  assert.doesNotMatch(command, /wc -c/);
});

test('launcher shim exports the runtime root without touching PATH', () => {
  const shim = buildRemoteLauncherShim();
  assert.match(shim, /^ROOT="\$CAIRNLY_HOME\/runtime"$/m);
  assert.match(shim, /CAIRNLY_RUNTIME_HOME="\$ROOT"/);
  assert.doesNotMatch(shim, /PATH=/);
});

test('launcher shim uses the atomic SSH activation pointer and local versioned paths', () => {
  const shim = buildRemoteLauncherShim();
  // `PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME` contains hyphens — POSIX `export`
  // cannot set it, so the shim must go through `exec env "K=V"`.
  assert.match(shim, new RegExp(`exec env "${escapeRegExp(PACKAGED_RUNTIME_INSTALL_DIR_ENV_KEY)}=\\$VERSION_ROOT/pyapp/\\$PLATFORM/pyapp"`));
  assert.match(shim, new RegExp(`^CAIRNLY_HOME="\\$HOME/\\.${escapeRegExp(variant.dataDir)}"$`, 'm'));
  assert.match(shim, /^ROOT="\$CAIRNLY_HOME\/runtime"$/m);
  assert.match(shim, /^IFS=" " read -r VERSION PLATFORM < "\$ROOT\/current-runtime"$/m);
  assert.match(shim, /^VERSION_ROOT="\$ROOT\/versions\/\$VERSION"$/m);
  for (const key of PACKAGED_ROUTING_ENV_KEYS) {
    assert.match(shim, new RegExp(`^unset [^\\n]*\\b${key}\\b`, 'm'));
  }
  assert.match(shim, /CAIRNLY_DATA_DIR="\$CAIRNLY_HOME"/);
  assert.match(shim, /CAIRNLY_RUNTIME_HOME="\$ROOT"/);
  assert.match(shim, /CAIRNLY_LOG_DIR="\$CAIRNLY_HOME\/logs"/);
  assert.match(shim, /CAIRNLY_RUNTIME_VERSION="\$VERSION"/);
  assert.match(shim, /CAIRNLY_RUNTIME_PLATFORM_KEY="\$PLATFORM"/);
  assert.doesNotMatch(shim, /CAIRNLY_VARIANT(?:_FILE)?=/);
  assert.doesNotMatch(shim, /RUNTIME_USER_TIMEZONE=/);
  assert.doesNotMatch(shim, /CAIRNLY_RUNTIME_CONFIG=/);
  assert.match(shim, /"\$VERSION_ROOT\/packaged\/\$PLATFORM\/runtime" "\$@"/);
  assert.match(shim, /^#!\/usr\/bin\/env sh/);
  assertPosixShellClean(shim, 'launcher shim');
});

test('remote-up passes the current Desktop timezone per process', () => {
  const previous = process.env.RUNTIME_USER_TIMEZONE;
  try {
    process.env.RUNTIME_USER_TIMEZONE = 'Asia/Shanghai';
    assert.equal(
      buildRemoteUpCommand('desktop-user'),
      `RUNTIME_USER_TIMEZONE='Asia/Shanghai' ${expectedRemoteRuntimeRoot()}/bin/${variant.runtimeCommand} remote-up --json --user-id 'desktop-user'`,
    );
  } finally {
    if (previous === undefined) delete process.env.RUNTIME_USER_TIMEZONE;
    else process.env.RUNTIME_USER_TIMEZONE = previous;
  }
});

test('remote-connect stages auth and starts with one scoped CLI command', () => {
  const previous = process.env.RUNTIME_USER_TIMEZONE;
  try {
    process.env.RUNTIME_USER_TIMEZONE = 'Asia/Shanghai';
    assert.equal(
      buildRemoteConnectCommand('desktop-user'),
      `RUNTIME_USER_TIMEZONE='Asia/Shanghai' ${expectedRemoteRuntimeRoot()}/bin/${variant.runtimeCommand} remote-connect --json --user-id 'desktop-user'`,
    );
  } finally {
    if (previous === undefined) delete process.env.RUNTIME_USER_TIMEZONE;
    else process.env.RUNTIME_USER_TIMEZONE = previous;
  }
});

test('remote-connect budgets auth staging and daemon startup together', async (t) => {
  let timeoutMs = 0;
  t.mock.method(sshCommands, 'run', async (_identity, _command, options = {}) => {
    timeoutMs = options.timeoutMs ?? 0;
    return {
      ok: true,
      stdout: '{"ok":true,"port":5511,"pid":4242,"token":"transport-token"}',
      stderr: '',
      exitCode: 0,
    };
  });
  const result = await connectRemoteRuntime({
    host: 'remote.example.test', user: 'developer', userId: 'desktop-user', sessionToken: 'opaque-session-token',
  });
  assert.equal(result.ok, true);
  assert.equal(timeoutMs, 120_000);
});

test('remote-connect sends auth only over stdin and parses the final runtime payload', {
  skip: process.platform === 'win32',
}, async () => {
  const result = await withFakeSsh(`
case " $* " in
  *opaque-session-token*) echo 'session token leaked into argv' >&2; exit 90 ;;
esac
received=$(cat)
test "$received" = 'opaque-session-token'
printf '%s\n' \
  '{"ok":true,"user_id":"desktop-user","reloaded":true}' \
  '{"ok":true,"port":5511,"pid":4242,"token":"transport-token","version":"1.2.3","already_running":true}'
`, () => connectRemoteRuntime({
    host: 'remote.example.test',
    user: 'developer',
    userId: 'desktop-user',
    sessionToken: 'opaque-session-token',
  }));

  assert.deepEqual(result, {
    ok: true,
    version: '1.2.3',
    alreadyRunning: true,
    runtimePort: 5511,
    runtimeTransportToken: 'transport-token',
  });
});

test('remote-connect classifies a structured failure after auth as runtime startup', {
  skip: process.platform === 'win32',
}, async () => {
  const result = await withFakeSsh(`
cat >/dev/null
printf '%s\n' '{"ok":true,"user_id":"desktop-user","reloaded":true}'
printf '%s\n' '{"ok":false,"error":"migration_failed_terminal","message":"Database migration failed.","retryable":false,"request_id":"request-123","runtime_diagnostics":[{"source":"runtime.log","content":"migration failed","truncated":false}]}' >&2
exit 7
`, () => connectRemoteRuntime({
    host: 'remote.example.test',
    user: 'developer',
    userId: 'desktop-user',
    sessionToken: 'opaque-session-token',
  }));

  assert.deepEqual(result, {
    ok: false,
    error: 'Database migration failed.',
    phase: 'start',
    runtimeFailure: {
      code: 'migration_failed_terminal',
      message: 'Database migration failed.',
      retryable: false,
      requestId: 'request-123',
    },
    runtimeDiagnostics: [{
      source: 'runtime.log',
      content: 'migration failed',
      truncated: false,
    }],
  });
});

test('configure command writes metadata + shim atomically and clears obsolete config', () => {
  const command = buildRemoteConfigureCommand('1.2.3', REMOTE_PLATFORM);
  const versionRoot = expectedRemoteVersionRoot('1.2.3');
  assert.ok(command.includes(`VERSION_ROOT="${versionRoot}"`));
  assert.ok(command.includes(`rm -rf "${versionRoot}/pyapp/${REMOTE_PLATFORM}/pyapp"`));
  assert.ok(command.includes('rm -f "$ROOT/config.json" "$VERSION_ROOT/config.json"'));
  assert.doesNotMatch(command, /versions\/\*\/config\.json/);
  assert.doesNotMatch(command, /__CAIRNLY_REMOTE_CONFIG__/);
  assert.doesNotMatch(command, /variant\.json|__CAIRNLY_REMOTE_VARIANT__/);
  assert.match(command, new RegExp(`cat > "\\$ROOT/bin/${escapeRegExp(variant.runtimeCommand)}\\.next" <<'__CAIRNLY_REMOTE_SHIM__'`));
  assert.match(command, new RegExp(`chmod 755 "\\$ROOT/bin/${escapeRegExp(variant.runtimeCommand)}\\.next"`));
  assert.doesNotMatch(command, new RegExp(`mv -f "\\$ROOT/bin/${escapeRegExp(variant.runtimeCommand)}\\.next"`));
  // The pyapp install dir must never be pre-created — PyApp treats its
  // existence as "already installed".
  assert.doesNotMatch(command, /mkdir[^\n]*pyapp/);
  assertPosixShellClean(command, 'configure command');
});

test('warm command targets the explicit new version, not the shim', () => {
  const command = buildRemoteWarmCommand('1.2.3', REMOTE_PLATFORM, 'version');
  const root = expectedRemoteRuntimeRoot();
  const versionRoot = expectedRemoteVersionRoot('1.2.3');
  for (const key of PACKAGED_ROUTING_ENV_KEYS) {
    assert.match(command, new RegExp(`^unset [^;]*\\b${key}\\b`));
  }
  assert.match(command, new RegExp(`; env "${escapeRegExp(PACKAGED_RUNTIME_INSTALL_DIR_ENV_KEY)}=${escapeRegExp(versionRoot)}/pyapp/${REMOTE_PLATFORM}/pyapp"`));
  assert.match(command, new RegExp(`CAIRNLY_HOME="\\$HOME/\\.${escapeRegExp(variant.dataDir)}"`));
  assert.match(command, new RegExp(`CAIRNLY_RUNTIME_HOME="${escapeRegExp(root)}"`));
  assert.match(command, new RegExp(`CAIRNLY_RUNTIME_VERSION="1\\.2\\.3"`));
  assert.match(command, new RegExp(`CAIRNLY_RUNTIME_PLATFORM_KEY="${REMOTE_PLATFORM}"`));
  assert.doesNotMatch(command, /CAIRNLY_VARIANT(?:_FILE)?=/);
  assert.match(command, /RUNTIME_USER_TIMEZONE='[^']+'/);
  assert.doesNotMatch(command, /CAIRNLY_RUNTIME_CONFIG=/);
  assert.match(command, new RegExp(`"${escapeRegExp(versionRoot)}/packaged/${REMOTE_PLATFORM}/runtime" --version$`));
  assert.doesNotMatch(command, /\/bin\//);

  const restore = buildRemoteWarmCommand('1.2.3', REMOTE_PLATFORM, 'restore');
  assert.match(restore, /self restore$/);

  const status = buildRemoteWarmCommand('1.2.3', REMOTE_PLATFORM, 'status');
  assert.match(status, /status --json$/);
  assert.doesNotMatch(status, /\/bin\//);
});

test('activate command publishes one SSH pointer and staged shim without pruning shared paths', () => {
  const command = buildRemoteActivateCommand('1.2.3', REMOTE_PLATFORM);
  assert.match(command, /printf '%s %s\\n' '1\.2\.3' 'linux-x64' > "\$ROOT\/current-runtime\.tmp"/);
  assert.match(command, /printf '%s\\n' '1\.2\.3' > "\$ROOT\/current-version\.tmp"/);
  assert.match(command, /mv -f "\$ROOT\/current-runtime\.tmp" "\$ROOT\/current-runtime"/);
  assert.match(command, new RegExp(`mv -f "\\$ROOT/bin/${escapeRegExp(variant.runtimeCommand)}\\.next" "\\$ROOT/bin/${escapeRegExp(variant.runtimeCommand)}"`));
  assert.match(command, /mv -f "\$ROOT\/current-version\.tmp" "\$ROOT\/current-version"/);
  assert.ok(command.indexOf('current-runtime.tmp" "$ROOT/current-runtime') < command.indexOf('.next" "$ROOT/bin/'));
  assert.ok(command.indexOf('.next" "$ROOT/bin/') < command.indexOf('current-version.tmp" "$ROOT/current-version'));
  assert.doesNotMatch(command, /rm -rf/);
  assertPosixShellClean(command, 'activate command');
});

test('parseRemoteRuntimeStatusPayload normalizes status JSON from the remote CLI', () => {
  const parsed = parseRemoteRuntimeStatusPayload(
    JSON.stringify({
      running: true,
      healthy: true,
      version: '0.4.0',
      variant: 'dev',
      remote_bootstrap_capabilities: ['remote-up', 'stage-auth', 'remote-connect'],
      remote_bootstrap_protocol_version: REQUIRED_REMOTE_BOOTSTRAP_PROTOCOL_VERSION,
      pid: 987,
      port: 6222,
      lock_path: '/tmp/runtime.lock',
    }),
  );

  assert.deepEqual(parsed, {
    running: true,
    healthy: true,
    installed: true,
    statusCommandAvailable: true,
    version: '0.4.0',
    variant: 'dev',
    capabilities: ['remote-up', 'stage-auth', 'remote-connect'],
    protocolVersion: REQUIRED_REMOTE_BOOTSTRAP_PROTOCOL_VERSION,
    pid: 987,
    port: 6222,
    lockPath: '/tmp/runtime.lock',
  });
});

test('runtime status with the wrong variant triggers launcher repair', () => {
  const wrongVariant = variant.variant === 'prod' ? 'dev' : 'prod';
  const status = {
    running: true,
    healthy: true,
    installed: true,
    statusCommandAvailable: true,
    version: '0.4.0',
    variant: wrongVariant,
    capabilities: [...REQUIRED_REMOTE_BOOTSTRAP_CAPABILITIES],
    protocolVersion: REQUIRED_REMOTE_BOOTSTRAP_PROTOCOL_VERSION,
  };

  assert.equal(needsRuntimeUpgrade(status, '0.4.0'), true);
  assert.equal(needsRuntimeUpgrade({ ...status, variant: variant.variant }, '0.4.0'), false);
});

test('same-version runtimes without the remote bootstrap capability contract are repaired', () => {
  const current = {
    running: true,
    healthy: true,
    installed: true,
    statusCommandAvailable: true,
    version: '1.2.3-beta.1',
    variant: variant.variant,
    capabilities: [...REQUIRED_REMOTE_BOOTSTRAP_CAPABILITIES],
    protocolVersion: REQUIRED_REMOTE_BOOTSTRAP_PROTOCOL_VERSION,
  };

  assert.equal(needsRuntimeUpgrade(current, '1.2.3-beta.1'), false);
  assert.equal(needsRuntimeUpgrade({ ...current, capabilities: ['remote-up'] }, '1.2.3-beta.1'), true);
  assert.equal(needsRuntimeUpgrade({ ...current, capabilities: [] }, '1.2.3-beta.1'), true);
});

test('same-version runtimes without the current bootstrap protocol are repaired', () => {
  const current = {
    running: true,
    healthy: true,
    installed: true,
    statusCommandAvailable: true,
    version: '1.2.3-beta.1',
    variant: variant.variant,
    capabilities: [...REQUIRED_REMOTE_BOOTSTRAP_CAPABILITIES],
    protocolVersion: REQUIRED_REMOTE_BOOTSTRAP_PROTOCOL_VERSION,
  };

  assert.equal(needsRuntimeUpgrade(current, '1.2.3-beta.1'), false);
  assert.equal(needsRuntimeUpgrade({ ...current, protocolVersion: undefined }, '1.2.3-beta.1'), true);
  assert.equal(needsRuntimeUpgrade({ ...current, protocolVersion: 0 }, '1.2.3-beta.1'), true);
  assert.equal(needsRuntimeUpgrade({ ...current, protocolVersion: 2 }, '1.2.3-beta.1'), false);
});

test('runtime release identity is exact, including prerelease labels', () => {
  const current = {
    running: false,
    healthy: false,
    installed: true,
    statusCommandAvailable: true,
    version: '1.2.3-beta.1',
    variant: variant.variant,
    capabilities: [...REQUIRED_REMOTE_BOOTSTRAP_CAPABILITIES],
    protocolVersion: REQUIRED_REMOTE_BOOTSTRAP_PROTOCOL_VERSION,
  };

  assert.equal(needsRuntimeUpgrade(current, '1.2.3-beta.1'), false);
  assert.equal(needsRuntimeUpgrade(current, '1.2.3'), true);
  assert.equal(needsRuntimeUpgrade(current, '1.2.3-rc.1'), true);
});

test('runtime artifact cache reuse requires matching size and sha256', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-remote-runtime-artifact-'));
  const binary = join(root, 'runtime');
  const bytes = Buffer.from('verified runtime bytes');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  try {
    writeFileSync(binary, bytes);
    assert.equal(await runtimeArtifactMatches(binary, sha256, bytes.length), true);
    assert.equal(await runtimeArtifactMatches(binary, sha256, bytes.length + 1), false);

    writeFileSync(binary, Buffer.from('tampered runtime bytes'));
    assert.equal(await runtimeArtifactMatches(binary, sha256), false);
    assert.equal(await runtimeArtifactMatches(join(root, 'missing'), sha256), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
