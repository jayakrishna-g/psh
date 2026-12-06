import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildRemotePlatformProbeCommand,
  parseRemotePlatformProbe,
} from '../src/main/ssh/remote-platform.ts';

test('probe command asks for OS, arch, libc, musl, and shell in one round trip', () => {
  const command = buildRemotePlatformProbeCommand();
  assert.match(command, /uname -s/);
  assert.match(command, /uname -m/);
  assert.match(command, /getconf GNU_LIBC_VERSION/);
  assert.match(command, /ldd --version/);
  assert.match(command, /ld-musl/);
  assert.match(command, /__CAIRNLY_SHELL__/);
  assert.match(command, /\$\{SHELL:-\}/);
});

test('classifies glibc Linux x86_64 as linux-x64', () => {
  const probe = parseRemotePlatformProbe('Linux\nx86_64\nglibc 2.35\n__CAIRNLY_SHELL__=/bin/bash\n');
  assert.deepEqual(probe, {
    ok: true,
    platformKey: 'linux-x64',
    platform: 'linux',
    shell: '/bin/bash',
  });
});

test('classifies amd64 alias as linux-x64', () => {
  const probe = parseRemotePlatformProbe('Linux\namd64\nglibc 2.28\n');
  assert.deepEqual(probe, {
    ok: true,
    platformKey: 'linux-x64',
    platform: 'linux',
    shell: null,
  });
});

test('classifies aarch64 Linux as linux-arm64', () => {
  const probe = parseRemotePlatformProbe('Linux\naarch64\nglibc 2.31\n');
  assert.deepEqual(probe, {
    ok: true,
    platformKey: 'linux-arm64',
    platform: 'linux',
    shell: null,
  });
});

test('classifies glibc from GNU ldd fallback output', () => {
  const probe = parseRemotePlatformProbe('Linux\nx86_64\nldd (GNU libc) 2.28\n');
  assert.deepEqual(probe, {
    ok: true,
    platformKey: 'linux-x64',
    platform: 'linux',
    shell: null,
  });
});

test('classifies glibc from Ubuntu ldd fallback output', () => {
  const probe = parseRemotePlatformProbe(
    'Linux\nx86_64\nldd (Ubuntu GLIBC 2.35-0ubuntu3.8) 2.35\n',
  );
  assert.deepEqual(probe, {
    ok: true,
    platformKey: 'linux-x64',
    platform: 'linux',
    shell: null,
  });
});

test('classifies Apple Silicon macOS as darwin-arm64 (no glibc line)', () => {
  const probe = parseRemotePlatformProbe('Darwin\narm64\n');
  assert.deepEqual(probe, {
    ok: true,
    platformKey: 'darwin-arm64',
    platform: 'darwin',
    shell: null,
  });
});

test('classifies Intel macOS as darwin-x64', () => {
  const probe = parseRemotePlatformProbe('Darwin\nx86_64\n');
  assert.deepEqual(probe, {
    ok: true,
    platformKey: 'darwin-x64',
    platform: 'darwin',
    shell: null,
  });
});

test('rejects musl remotes (loader marker, no glibc)', () => {
  const probe = parseRemotePlatformProbe('Linux\nx86_64\n/lib/ld-musl-x86_64.so.1\n');
  assert.equal(probe.ok, false);
  assert.equal(!probe.ok && probe.reason, 'musl');
  assert.match(!probe.ok ? probe.detail : '', /musl/);
});

test('rejects musl reported directly by ldd', () => {
  const probe = parseRemotePlatformProbe('Linux\nx86_64\nmusl libc (x86_64)\n');
  assert.equal(probe.ok, false);
  assert.equal(!probe.ok && probe.reason, 'musl');
});

test('accepts glibc hosts that also expose a musl loader', () => {
  // e.g. a glibc distro with musl installed as a package — glibc wins.
  const probe = parseRemotePlatformProbe('Linux\nx86_64\nglibc 2.35\n/lib/ld-musl-x86_64.so.1\n');
  assert.deepEqual(probe, {
    ok: true,
    platformKey: 'linux-x64',
    platform: 'linux',
    shell: null,
  });
});

test('rejects glibc older than the 2.17 floor', () => {
  const probe = parseRemotePlatformProbe('Linux\nx86_64\nglibc 2.12\n');
  assert.equal(probe.ok, false);
  assert.equal(!probe.ok && probe.reason, 'glibc-too-old');
});

test('accepts glibc exactly at the 2.17 floor', () => {
  const probe = parseRemotePlatformProbe('Linux\nx86_64\nglibc 2.17\n');
  assert.deepEqual(probe, {
    ok: true,
    platformKey: 'linux-x64',
    platform: 'linux',
    shell: null,
  });
});

test('rejects Windows-flavored uname output', () => {
  const probe = parseRemotePlatformProbe('MINGW64_NT-10.0-19045\nx86_64\n');
  assert.equal(probe.ok, false);
  assert.equal(!probe.ok && probe.reason, 'windows');
});

test('rejects Windows cmd error output', () => {
  const probe = parseRemotePlatformProbe("'uname' is not recognized as an internal or external command\n");
  assert.equal(probe.ok, false);
  assert.equal(!probe.ok && probe.reason, 'windows');
});

test('rejects unsupported architectures with detail', () => {
  const probe = parseRemotePlatformProbe('Linux\nriscv64\nglibc 2.35\n');
  assert.equal(probe.ok, false);
  assert.equal(!probe.ok && probe.reason, 'unknown');
  assert.match(!probe.ok ? probe.detail : '', /riscv64/);
});

test('rejects Linux when libc cannot be verified', () => {
  const probe = parseRemotePlatformProbe('Linux\nx86_64\n');
  assert.equal(probe.ok, false);
  assert.equal(!probe.ok && probe.reason, 'unknown');
  assert.match(!probe.ok ? probe.detail : '', /verify glibc/);
});

test('rejects unsupported operating systems', () => {
  const probe = parseRemotePlatformProbe('FreeBSD\namd64\n');
  assert.equal(probe.ok, false);
  assert.equal(!probe.ok && probe.reason, 'unknown');
});

test('rejects empty probe output', () => {
  const probe = parseRemotePlatformProbe('');
  assert.equal(probe.ok, false);
  assert.equal(!probe.ok && probe.reason, 'unknown');
});
