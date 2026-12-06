import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ensureRuntimeReady,
  ensureRuntimeInstalled,
  RuntimeInstallError,
  packagedRuntimeArtifactRecordPath,
  packagedRuntimeEnvironmentExecutablePath,
  packagedRuntimeInstallDir,
  runtimeBootstrapOptions,
  runtimeConstraintsFile,
  runtimeInstallRoot,
  runtimeInstanceDir,
  runtimeInstanceEnv,
  runtimeInstanceIdHash,
  runtimeInstanceLogPath,
  runtimeInstanceLogsDir,
  runtimeRegistryRecord,
  runtimeRegistryRecordPath,
  removeRuntimeInstallConfigs,
  runtimeLauncherPath,
  onboardingLogPathForRuntimeInstance,
  stagedPackagedRuntimeBinaryPath,
  runtimeVersionLayoutSegments,
  runtimeVariantHomeDirectory,
  writeRuntimeLauncher,
  writeRuntimeRegistryRecord,
} from '../../src/node-runtime/runtime-bootstrap.js';
import { createLocalRuntimeCliAdapter } from '../../src/node-runtime/runtime-cli.js';
import { packagedRuntimeBinaryPath } from '../../src/node-runtime/runtime-binary.js';
import { writeVersionCommand } from '../helpers/version-command.js';
import { runExecaSync } from '../../src/node-runtime/lifecycle/command-runner.js';
import { variant as currentVariant } from '../../src/node-runtime/variant.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..', '..');
const PROD_VARIANT = {
  variant: 'prod',
  appName: 'Cairnly',
  appId: 'com.cairnly',
  dataDir: 'cairnly',
  runtimeCommand: 'cairnly-local-runtime',
  cliCommand: 'cairnly',
  cliPackageName: 'cairnly-cli',
  electronUpdateChannel: 'latest',
} as const;
const BETA_VARIANT = {
  variant: 'beta',
  appName: 'CairnlyBeta',
  appId: 'com.cairnly.beta.desktop',
  dataDir: 'cairnly-beta',
  runtimeCommand: 'cairnly-local-runtime-beta',
  cliCommand: 'cairnly-beta',
  cliPackageName: 'cairnly-cli-beta',
  electronUpdateChannel: 'beta',
} as const;
const DEV_VARIANT = {
  variant: 'dev',
  appName: 'Cairnly Dev',
  appId: 'com.cairnly.dev.desktop',
  dataDir: 'cairnly-dev',
  runtimeCommand: 'cairnly-local-runtime-dev',
  cliCommand: 'cairnly-dev',
  cliPackageName: 'cairnly-cli-dev',
  electronUpdateChannel: 'latest',
} as const;

test('runtime bootstrap is exported only as an explicit Node-only subpath', () => {
  const packageJson = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf-8'));
  const rootSourceFiles = readdirSync(join(packageRoot, 'src'), { withFileTypes: true })
    .filter((entry) => entry.isFile());
  const rootBarrel = readFileSync(join(packageRoot, 'src', 'entrypoints', 'index.ts'), 'utf-8');

  assert.deepEqual(rootSourceFiles, []);
  assert.equal(packageJson.exports['.'].default, './dist/entrypoints/index.js');
  assert.equal(packageJson.exports['./runtime-bootstrap'].default, './dist/node-runtime/runtime-bootstrap.js');
  assert.equal(packageJson.exports['./runtime-binary'].default, './dist/node-runtime/runtime-binary.js');
  assert.equal(packageJson.exports['./node'].default, './dist/entrypoints/node.js');
  assert.equal(packageJson.exports['./react'].default, './dist/entrypoints/react.js');
  assert.equal(packageJson.exports['./streaming'].default, './dist/entrypoints/streaming.js');
  assert.equal(packageJson.exports['./package.json'], './package.json');
  // Clients ship the manifest only (not the per-platform binaries); the host
  // binary is bundled by the desktop packager, and cli/vscode download theirs
  // from the manifest's public URL on first run.
  assert.ok(packageJson.files.includes('runtime-bin/manifest.json'));
  assert.equal(packageJson.files.includes('runtime-bin'), false);
  assert.equal(rootBarrel.includes('runtime-bootstrap'), false);
  assert.equal(rootBarrel.includes('runtime-binary'), false);
});

for (const variant of [PROD_VARIANT, BETA_VARIANT, DEV_VARIANT]) {
  test(`runtime bootstrap defaults are ${variant.variant}-scoped without explicit overrides`, () => {
    const previous = captureRuntimeEnv();
    try {
      delete process.env.CAIRNLY_HOME;
      delete process.env.CAIRNLY_RUNTIME_HOME;
      assert.ok(runtimeInstallRoot({ variant }).endsWith(join(`.${variant.dataDir}`, 'runtime')));
      const executable = variant.runtimeCommand + (process.platform === 'win32' ? '.cmd' : '');
      assert.ok(runtimeLauncherPath({ variant }).endsWith(join('bin', executable)));
    } finally {
      restoreRuntimeEnv(previous);
    }
  });
}

test('packaged bootstrap removes obsolete configs before daemon reuse', () => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-metadata-preflight-package-'));
  const runtimeHome = mkdtempSync(join(tmpdir(), 'cairnly-runtime-metadata-preflight-home-'));
  const previous = captureRuntimeEnv();
  try {
    setRuntimeEnv(runtimeHome);
    const ensureOptions = {
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      runtimeBinaryPackageRoot: packageRoot,
      runtimeBinaryResourceRoot: null,
      packagedRuntimeRequired: true,
    } as const;
    mkdirSync(join(runtimeHome, 'versions', '1.2.3'), { recursive: true });
    writeFileSync(join(runtimeHome, 'config.json'), '{}');
    writeFileSync(join(runtimeHome, 'versions', '1.2.3', 'config.json'), '{}');
    const bootstrapOptions = runtimeBootstrapOptions(ensureOptions);

    assert.equal(bootstrapOptions.prepareRuntimeMetadata?.(), undefined);
    assert.equal(existsSync(join(runtimeHome, 'config.json')), false);
    assert.equal(existsSync(join(runtimeHome, 'versions', '1.2.3', 'config.json')), false);
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(packageRoot, { recursive: true, force: true });
    rmSync(runtimeHome, { recursive: true, force: true });
  }
});

test('runtime layout contract is host-independent for local and SSH consumers', () => {
  const layout = runtimeVersionLayoutSegments({
    runtimeVersion: '1.2.3',
    platformKey: 'linux-x64',
  });

  assert.equal(runtimeVariantHomeDirectory(PROD_VARIANT), '.cairnly');
  assert.deepEqual(layout.versionDir, ['versions', '1.2.3']);
  assert.deepEqual(layout.packagedRuntimeBinaryPath, [
    'versions', '1.2.3', 'packaged', 'linux-x64', 'runtime',
  ]);
  assert.deepEqual(layout.pyappInstallDir, [
    'versions', '1.2.3', 'pyapp', 'linux-x64', 'pyapp',
  ]);
});

test('runtime instance paths split version assets from flat instance state', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-instance-paths-'));
  const previous = captureRuntimeEnv();
  try {
    setRuntimeEnv(root);

    const scopedOptions = {
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.4',
      scopeUserId: 'user@example.com',
    } as const;
    const instanceDir = runtimeInstanceDir(scopedOptions);
    const instanceId = runtimeInstanceIdHash(scopedOptions);
    const otherScopeInstanceId = runtimeInstanceIdHash({
      ...scopedOptions,
      scopeUserId: 'other-user@example.com',
    });
    assert.equal(instanceDir, join(root, 'instances', instanceId));
    assert.notEqual(instanceId, otherScopeInstanceId);
    const logsDir = runtimeInstanceLogsDir(scopedOptions);
    assert.equal(logsDir, join(process.env.CAIRNLY_HOME!, 'logs', 'runtime', instanceId));
    assert.match(logsDir, /[/\\]logs[/\\]runtime[/\\][a-f0-9]{16}$/);
    assert.equal(
      runtimeInstanceLogPath(scopedOptions),
      join(logsDir, 'runtime.log'),
    );
    assert.equal(
      onboardingLogPathForRuntimeInstance(scopedOptions),
      join(logsDir, 'setup.ndjson'),
    );
    const defaultOptions = {
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.4',
    } as const;
    const defaultLogsDir = runtimeInstanceLogsDir(defaultOptions);
    const defaultInstanceId = runtimeInstanceIdHash(defaultOptions);
    const defaultInstanceDir = join(root, 'instances', defaultInstanceId);
    assert.deepEqual(runtimeInstanceEnv(defaultOptions), {
      CAIRNLY_HOME: process.env.CAIRNLY_HOME!,
      CAIRNLY_DATA_DIR: process.env.CAIRNLY_HOME!,
      CAIRNLY_RUNTIME_HOME: root,
      CAIRNLY_RUNTIME_INSTANCE_DIR: defaultInstanceDir,
      CAIRNLY_LOG_DIR: join(process.env.CAIRNLY_HOME!, 'logs'),
      CAIRNLY_RUNTIME_LOG_DIR: defaultLogsDir,
      CAIRNLY_RUNTIME_LOG_ID: defaultInstanceId,
      CAIRNLY_RUNTIME_VERSION: '1.2.4',
      CAIRNLY_RUNTIME_INSTANCE: 'desktop',
      CAIRNLY_RUNTIME_CLIENT_ID: 'desktop',
      CAIRNLY_RUNTIME_CLIENT_UID: 'client-default',
      CAIRNLY_RUNTIME_CLIENT_UID_HASH: 'client-default',
      CAIRNLY_RUNTIME_INSTANCE_ID: defaultInstanceId,
      CAIRNLY_RUNTIME_PLATFORM_KEY: `${process.platform}-${process.arch}`,
      CAIRNLY_RUNTIME_REGISTRY_RECORD: join(root, 'registry', 'instances', `${defaultInstanceId}.json`),
      RUNTIME_USER_TIMEZONE: 'Etc/UTC',
    });

    const clientEnv = runtimeInstanceEnv({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.4',
      clientUid: 'desktop-profile-123',
    });
    assert.equal(clientEnv.CAIRNLY_RUNTIME_CLIENT_UID, 'desktop-profile-123');
    assert.match(clientEnv.CAIRNLY_RUNTIME_CLIENT_UID_HASH!, /^[a-f0-9]{16}$/);
    assert.equal(clientEnv.CAIRNLY_RUNTIME_INSTANCE_DIR?.includes('desktop-profile-123'), false);

    const record = runtimeRegistryRecord({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.4',
      scopeUserId: 'user@example.com',
    });
    assert.equal(record.paths.instanceDir, instanceDir);
    assert.equal(record.paths.logDir, logsDir);
    assert.equal(record.paths.setupLogPath, join(logsDir, 'setup.ndjson'));
    assert.equal(record.paths.lockPath, join(instanceDir, 'runtime.lock'));
    assert.equal(record.packagedArtifactId, 'packaged-1.2.4');
    assert.equal(record.pyapp.state, 'missing');
    assert.equal(record.pyapp.installDir, join(root, 'versions', '1.2.4', 'pyapp', `${process.platform}-${process.arch}`, 'pyapp'));
    assert.equal(record.pyapp.installDirExists, false);
    assert.equal(record.pyapp.lastWarmAttemptAt, null);
    assert.equal(record.pyapp.lastWarmSucceededAt, null);
    const recordPath = writeRuntimeRegistryRecord({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.4',
      scopeUserId: 'user@example.com',
    });
    assert.deepEqual(JSON.parse(readFileSync(recordPath, 'utf-8')).paths, record.paths);
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('runtime registry reports PyApp install directory presence as telemetry', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-dir-presence-'));
  const previous = captureRuntimeEnv();
  try {
    setRuntimeEnv(root);
    const options = {
      clientName: 'desktop' as const,
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
    };
    const installDir = packagedRuntimeInstallDir(options);

    assert.equal(runtimeRegistryRecord(options).pyapp.state, 'missing');
    assert.equal(runtimeRegistryRecord(options).pyapp.installDirExists, false);

    mkdirSync(installDir, { recursive: true });

    assert.equal(runtimeRegistryRecord(options).pyapp.state, 'present');
    assert.equal(runtimeRegistryRecord(options).pyapp.installDirExists, true);
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('managed commands resolve inside the versioned PyApp environment', () => {
  const options = {
    clientName: 'desktop' as const,
    clientVersion: '1.2.3',
    requiredRuntimeVersion: '1.2.3',
  };
  const expected = process.platform === 'win32'
    ? join(packagedRuntimeInstallDir(options), 'Scripts', 'example-cli.exe')
    : join(packagedRuntimeInstallDir(options), 'bin', 'example-cli');

  assert.equal(packagedRuntimeEnvironmentExecutablePath(options, 'example-cli'), expected);
  assert.throws(
    () => packagedRuntimeEnvironmentExecutablePath(options, '../example-cli'),
    /Invalid managed runtime command name/,
  );
});

test(
  'beta runtime launcher wrapper exec\'s the inner cairnly-local-runtime',
  { skip: process.platform === 'win32' },
  () => {
    // P2 (release-tooling fix plan): the beta build does not ship its own
    // Python console script — pyproject only declares `cairnly-local-runtime`
    // and `cairnly-local-runtime-dev`. Beta depends on a wrapper at
    // `<runtime-home>/bin/cairnly-local-runtime-beta` that exec's the inner
    // `<runtime-home>/tools/bin/cairnly-local-runtime`. Earlier tests only
    // checked the path string; this one writes a fake inner binary, calls
    // `writeRuntimeLauncher` for the beta variant, then runs the wrapper
    // end-to-end to confirm the exec chain actually fires.
    const beta = {
      variant: 'beta',
      appName: 'CairnlyBeta',
      appId: 'com.cairnly.beta.desktop',
      dataDir: 'cairnly-beta',
      runtimeCommand: 'cairnly-local-runtime-beta',
      cliCommand: 'cairnly-beta',
      cliPackageName: 'cairnly-cli-beta',
      electronUpdateChannel: 'beta',
    } as const;

    const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-beta-launcher-'));
    const previous = captureRuntimeEnv();
    try {
      setRuntimeEnv(root);
      // Inner stub: echoes a sentinel + whatever args it was called with so
      // we can confirm exec passthrough works.
      writeExecutable(
        join(root, 'tools', 'bin', 'cairnly-local-runtime'),
        '#!/usr/bin/env sh\nprintf "beta-inner-stub: %s\\n" "$*"\n',
      );

      writeRuntimeLauncher({
        clientName: 'desktop',
        clientVersion: '26.515.0-beta.1',
        requiredRuntimeVersion: '26.515.0-beta.1',
        variant: beta,
      });

      const launcher = join(root, 'bin', 'cairnly-local-runtime-beta');
      assert.equal(existsSync(launcher), true, 'beta launcher not created');
      const result = spawnSync(launcher, ['--probe'], { encoding: 'utf-8' });
      assert.equal(result.status, 0, `launcher exited non-zero: ${result.stderr}`);
      assert.match(result.stdout, /beta-inner-stub: --probe/);

      // The wrapper must NOT have been written under the stable launcher
      // name — those need to stay isolated so a parallel stable install
      // doesn't collide.
      assert.equal(
        existsSync(join(root, 'bin', 'cairnly-local-runtime')),
        false,
        'beta wrapper accidentally created the stable launcher name',
      );
    } finally {
      restoreRuntimeEnv(previous);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test('runtimeInstallRoot honors CAIRNLY_RUNTIME_HOME', () => {
  const previous = captureRuntimeEnv();
  try {
    process.env.CAIRNLY_RUNTIME_HOME = '/tmp/cairnly-runtime-home';
    assert.equal(runtimeInstallRoot(), '/tmp/cairnly-runtime-home');
  } finally {
    restoreRuntimeEnv(previous);
  }
});

test('runtimeConstraintsFile resolves package resources from nested implementation folders', () => {
  const previous = process.env.CAIRNLY_RUNTIME_CONSTRAINTS_FILE;
  delete process.env.CAIRNLY_RUNTIME_CONSTRAINTS_FILE;
  try {
    assert.equal(
      runtimeConstraintsFile(),
      join(packageRoot, 'scripts', 'runtime-bootstrap', 'runtime-constraints.txt'),
    );
  } finally {
    if (previous === undefined) {
      delete process.env.CAIRNLY_RUNTIME_CONSTRAINTS_FILE;
    } else {
      process.env.CAIRNLY_RUNTIME_CONSTRAINTS_FILE = previous;
    }
  }
});

test('runtime bootstrap exposes a Node-owned repair callback', () => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-empty-package-'));
  try {
    const options = runtimeBootstrapOptions({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      runtimeBinaryPackageRoot: packageRoot,
      runtimeBinaryResourceRoot: null,
    });

    assert.equal(options.expectedRuntimeVersion, '1.2.3');
    assert.equal(typeof options.repairRuntime, 'function');
  } finally {
    rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('runtime bootstrap propagates the offline image contract from the packaged manifest', () => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-offline-package-'));
  try {
    const platformKey = `${process.platform}-${process.arch}`;
    const executable = packagedRuntimeBinaryPath({
      packageRoot,
      command: currentVariant.runtimeCommand,
    });
    mkdirSync(dirname(executable), { recursive: true });
    writeFileSync(executable, 'offline-runtime-binary');
    writeFileSync(join(packageRoot, 'runtime-bin', 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      installModel: {
        source: 'embedded-runtime-image',
        offline: true,
        bundledDependencyGroups: [],
      },
      platforms: {
        [platformKey]: {
          path: `${platformKey}/${currentVariant.runtimeCommand}${process.platform === 'win32' ? '.exe' : ''}`,
          installModel: {
            offline: true,
            bundledDependencyGroups: [],
          },
        },
      },
    }));

    const options = runtimeBootstrapOptions({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      runtimeBinaryPackageRoot: packageRoot,
      runtimeBinaryResourceRoot: null,
    });

    assert.equal(options.offlineRuntimeBundle, true);
    assert.deepEqual(options.bundledDependencyGroups, []);
    assert.deepEqual(createLocalRuntimeCliAdapter(options).commandInfo(), {
      mode: 'packaged',
      command: executable,
      argsPrefix: [],
      cwd: undefined,
      scopeUserId: undefined,
      offlineRuntimeBundle: true,
      bundledDependencyGroups: [],
    });
  } finally {
    rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('packaged-required runtime bootstrap fails closed when the bundled binary is missing', async () => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-required-missing-'));
  const runtimeHome = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-required-home-'));
  const previous = captureRuntimeEnv();
  try {
    setRuntimeEnv(runtimeHome);
    const expectedRuntimeBinary = packagedRuntimeBinaryPath({
      packageRoot,
      command: currentVariant.runtimeCommand,
    });
    const expectedStagedRuntimeBinary = stagedPackagedRuntimeBinaryPath(
      expectedRuntimeBinary,
      `${process.platform}-${process.arch}`,
      {
        clientName: 'desktop',
        clientVersion: '1.2.3',
        requiredRuntimeVersion: '1.2.3',
      },
    );
    const progress: Array<{ phase: string; message: string; detail?: Record<string, unknown> }> = [];
    const options = runtimeBootstrapOptions({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      runtimeBinaryPackageRoot: packageRoot,
      runtimeBinaryResourceRoot: null,
      packagedRuntimeRequired: true,
      onProgress: (event) => progress.push(event),
    });

    assert.equal(options.runtimeBinary, expectedStagedRuntimeBinary);
    assert.equal(options.expectedRuntimeVersion, '1.2.3');
    assert.equal(typeof options.repairRuntime, 'function');
    await assert.rejects(
      async () => await options.prepareRuntime?.(),
      (error) => error instanceof RuntimeInstallError
        && error.message.includes('Packaged runtime binary is missing')
        && error.guidance.includes('Reinstall Cairnly Desktop'),
    );
    assert.deepEqual(progress.map((event) => event.phase), [
      'runtime_bootstrapping',
      'verifying_packaged_runtime',
    ]);
    assert.equal(progress[0]?.detail?.source, 'packaged-required');
    assert.equal(progress[0]?.detail?.runtimeBinary, expectedStagedRuntimeBinary);
    assert.equal(progress[0]?.detail?.packagedRuntimeBinary, expectedRuntimeBinary);
    assert.equal(progress[1]?.detail?.exists, false);
    assert.throws(
      () => options.repairRuntime?.('version_mismatch'),
      (error) => error instanceof RuntimeInstallError
        && error.message.includes('version does not match')
        && error.guidance.includes('Reinstall Cairnly Desktop'),
    );
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(packageRoot, { recursive: true, force: true });
    rmSync(runtimeHome, { recursive: true, force: true });
  }
});

test('packaged-required runtime bootstrap stages the bundled binary before startup', () => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-required-package-'));
  const runtimeHome = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-required-home-'));
  const previous = captureRuntimeEnv();
  try {
    setRuntimeEnv(runtimeHome);
    const binary = packagedRuntimeBinaryPath({
      packageRoot,
      command: currentVariant.runtimeCommand,
    });
    writeExecutable(binary, '#!/usr/bin/env sh\nprintf "1.2.3\\n"\n');

    const progress: Array<{ phase: string; message: string; detail?: Record<string, unknown> }> = [];
    const options = runtimeBootstrapOptions({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      runtimeBinaryPackageRoot: packageRoot,
      runtimeBinaryResourceRoot: null,
      packagedRuntimeRequired: true,
      onProgress: (event) => progress.push(event),
    });

    assert.notEqual(options.runtimeBinary, binary);
    assert.match(options.runtimeBinary!, /[/\\]versions[/\\]1\.2\.3[/\\]packaged[/\\][^/\\]+[/\\]runtime(?:\.exe)?$/);
    assert.equal(existsSync(options.runtimeBinary!), false);
    assert.equal(options.expectedRuntimeVariant, currentVariant.variant);
    assert.equal(options.runtimeBinaryEnv?.CAIRNLY_VARIANT, undefined);
    assert.equal(options.runtimeBinaryEnv?.CAIRNLY_VARIANT_FILE, undefined);

    options.prepareRuntime?.();

    assert.equal(readFileSync(options.runtimeBinary!, 'utf-8'), '#!/usr/bin/env sh\nprintf "1.2.3\\n"\n');
    assert.deepEqual(progress.map((event) => event.phase), [
      'runtime_bootstrapping',
      'verifying_packaged_runtime',
      'verifying_packaged_runtime',
      'configuring_runtime',
    ]);
    assert.equal(progress[2]?.detail?.artifactPath, binary);
    assert.equal(progress[2]?.detail?.runtimeBinary, options.runtimeBinary);
    assert.equal(progress[2]?.detail?.staged, true);
    const artifactRecord = JSON.parse(readFileSync(packagedRuntimeArtifactRecordPath({
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
    }), 'utf-8'));
    assert.equal(artifactRecord.recordType, 'packaged-runtime-artifact');
    assert.equal(artifactRecord.id, 'packaged-1.2.3');
    assert.equal(artifactRecord.state, 'staged');
    assert.equal(artifactRecord.platformKey, `${process.platform}-${process.arch}`);
    assert.equal(artifactRecord.sourcePath, binary);
    assert.equal(artifactRecord.stagedPath, options.runtimeBinary);
    assert.match(artifactRecord.sha256, /^[a-f0-9]{64}$/);
    const registryRecord = JSON.parse(readFileSync(runtimeRegistryRecordPath({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
    }), 'utf-8'));
    assert.equal(registryRecord.packagedArtifactId, 'packaged-1.2.3');
    assert.equal(registryRecord.pyapp.state, 'missing');
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(packageRoot, { recursive: true, force: true });
    rmSync(runtimeHome, { recursive: true, force: true });
  }
});

test('a relaunch reuses an unchanged staged runtime binary and restages a changed one', () => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-required-package-'));
  const runtimeHome = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-required-home-'));
  const previous = captureRuntimeEnv();
  try {
    setRuntimeEnv(runtimeHome);
    const binary = packagedRuntimeBinaryPath({
      packageRoot,
      command: currentVariant.runtimeCommand,
    });
    writeExecutable(binary, '#!/usr/bin/env sh\nprintf "1.2.3\\n"\n');
    const launch = () => {
      const progress: Array<{ phase: string; detail?: Record<string, unknown> }> = [];
      const options = runtimeBootstrapOptions({
        clientName: 'desktop',
        clientVersion: '1.2.3',
        requiredRuntimeVersion: '1.2.3',
        runtimeBinaryPackageRoot: packageRoot,
        runtimeBinaryResourceRoot: null,
        packagedRuntimeRequired: true,
        onProgress: (event) => progress.push(event),
      });
      options.prepareRuntime?.();
      const record = JSON.parse(readFileSync(packagedRuntimeArtifactRecordPath({
        clientVersion: '1.2.3',
        requiredRuntimeVersion: '1.2.3',
      }), 'utf-8'));
      return { staged: progress[2]?.detail?.staged, record, runtimeBinary: options.runtimeBinary! };
    };

    const first = launch();
    assert.equal(first.staged, true);
    assert.ok(
      Math.abs(statSync(first.runtimeBinary).mtimeMs - statSync(binary).mtimeMs) < 1,
      'the staged copy carries the source mtime',
    );

    const second = launch();
    assert.equal(second.staged, false);
    assert.equal(second.record.sha256, first.record.sha256);

    // Same size, new content and mtime (an app update replaced the binary).
    writeExecutable(binary, '#!/usr/bin/env sh\nprintf "1.2.4\\n"\n');
    utimesSync(binary, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    const third = launch();
    assert.equal(third.staged, true);
    assert.equal(readFileSync(third.runtimeBinary, 'utf-8'), '#!/usr/bin/env sh\nprintf "1.2.4\\n"\n');
    assert.notEqual(third.record.sha256, first.record.sha256);
    assert.match(third.record.sha256, /^[a-f0-9]{64}$/);
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(packageRoot, { recursive: true, force: true });
    rmSync(runtimeHome, { recursive: true, force: true });
  }
});

test('packaged-required runtime status stages the bundled binary before prepareRuntime', async () => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-required-package-'));
  const runtimeHome = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-required-home-'));
  const previous = captureRuntimeEnv();
  try {
    setRuntimeEnv(runtimeHome);
    const binary = packagedRuntimeBinaryPath({
      packageRoot,
      command: currentVariant.runtimeCommand,
    });
    writeExecutable(binary, '#!/usr/bin/env sh\nprintf "1.2.3\\n"\n');

    const progress: Array<{ phase: string; message: string; detail?: Record<string, unknown> }> = [];
    const options = runtimeBootstrapOptions({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      runtimeBinaryPackageRoot: packageRoot,
      runtimeBinaryResourceRoot: null,
      packagedRuntimeRequired: true,
      onProgress: (event) => progress.push(event),
    });
    assert.equal(existsSync(options.runtimeBinary!), false);

    const runCalls: string[][] = [];
    const adapter = createLocalRuntimeCliAdapter(options, {
      runSync: (command, args) => {
        runCalls.push(args);
        assert.equal(command, options.runtimeBinary);
        assert.equal(existsSync(command), true, 'staged runtime binary should exist before first CLI command');
        if (args[0] === '--version') {
          return { status: 0, stdout: '1.2.3\n', stderr: '' };
        }
        assert.deepEqual(args, ['status', '--json']);
        return {
          status: 0,
          stdout: JSON.stringify({
            running: false,
            healthy: false,
            pid: null,
            port: null,
            lock_path: '/tmp/runtime.lock',
            version: '1.2.3',
          }),
          stderr: '',
        };
      },
    });

    const status = await adapter.status();

    assert.equal(status.running, false);
    assert.deepEqual(runCalls, [
      ['status', '--json'],
    ]);
    assert.equal(readFileSync(options.runtimeBinary!, 'utf-8'), '#!/usr/bin/env sh\nprintf "1.2.3\\n"\n');
    assert.deepEqual(progress.map((event) => event.phase), [
      'verifying_packaged_runtime',
    ]);
    assert.equal(progress[0]?.detail?.trigger, 'command');
    assert.equal(progress[0]?.detail?.artifactPath, binary);
    assert.equal(progress[0]?.detail?.runtimeBinary, options.runtimeBinary);
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(packageRoot, { recursive: true, force: true });
    rmSync(runtimeHome, { recursive: true, force: true });
  }
});

test('packaged-required ensureRuntimeReady stages a launcher and accepts its endpoint', async () => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-required-package-'));
  const runtimeHome = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-required-home-'));
  const previous = captureRuntimeEnv();
  try {
    setRuntimeEnv(runtimeHome);
    const binary = packagedRuntimeBinaryPath({
      packageRoot,
      command: currentVariant.runtimeCommand,
    });
    writeExecutable(binary, '#!/usr/bin/env sh\nprintf "1.2.3\\n"\n');

    const ensureOptions = {
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      runtimeBinaryPackageRoot: packageRoot,
      runtimeBinaryResourceRoot: null,
      packagedRuntimeRequired: true,
    } as const;
    const commands: string[] = [];
    const result = await ensureRuntimeReady({
      ...ensureOptions,
      fetchImpl: async () => { throw new Error('Managed startup must use the CLI'); },
      testHooks: { runSync: (_command, args) => {
        commands.push(args[0]!);
        if (args[0] === '--version') return { status: 0, stdout: '1.2.3', stderr: '' };
        assert.equal(args[0], 'ensure');
        return { status: 0, stderr: '', stdout: JSON.stringify({
          ok: true, running: true, ready: true, healthy: true,
          port: 6123, token: 'cli-token',
        }) };
      } },
    });
    assert.deepEqual(commands, ['--version', 'ensure']);

    assert.equal(result.installed, false);
    assert.notEqual(result.runtimeBinary, binary);
    assert.match(result.runtimeBinary, /[/\\]versions[/\\]1\.2\.3[/\\]packaged[/\\][^/\\]+[/\\]runtime(?:\.exe)?$/);
    assert.equal(existsSync(result.runtimeBinary), true, 'the CLI is the required lifecycle entry point');
    assert.equal(result.version, '1.2.3');
    assert.equal(result.runtimeUrl, 'http://127.0.0.1:6123');
    assert.equal(result.authToken, 'cli-token');
    assert.equal(existsSync(join(runtimeHome, 'versions', '1.2.3', 'config.json')), false);
    assert.equal(existsSync(runtimeRegistryRecordPath(ensureOptions)), true);
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(packageRoot, { recursive: true, force: true });
    rmSync(runtimeHome, { recursive: true, force: true });
  }
});

test('runtime bootstrap prefers an Electron-packaged runtime binary when present', () => {
  const resourcesRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-resources-'));
  const previous = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  try {
    const binary = packagedRuntimeBinaryPath({
      packageRoot: resourcesRoot,
      command: currentVariant.runtimeCommand,
    });
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, '');
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath = resourcesRoot;

    const options = runtimeBootstrapOptions({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
    });

    assert.equal(options.runtimeBinary, binary);
    assert.equal(options.repairRuntime, undefined);
    assert.equal(typeof options.prepareRuntime, 'function');
  } finally {
    if (previous === undefined) {
      delete (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    } else {
      (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath = previous;
    }
    rmSync(resourcesRoot, { recursive: true, force: true });
  }
});

test('runtime bootstrap can resolve a runtime binary from an explicit dependency package root', () => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-package-'));
  try {
    const binary = packagedRuntimeBinaryPath({
      packageRoot,
      command: currentVariant.runtimeCommand,
    });
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, '');

    const options = runtimeBootstrapOptions({
      clientName: 'vscode-extension',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      runtimeBinaryPackageRoot: packageRoot,
      runtimeBinaryResourceRoot: null,
    });

    assert.equal(options.runtimeBinary, binary);
    assert.equal(options.runtimeBinaryPackageRoot, packageRoot);
    assert.equal(options.repairRuntime, undefined);
    // Packaged mode pins PyApp's first-run install to a per-channel dir.
    const installDir = options.runtimeBinaryEnv?.['PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME'];
    assert.equal(typeof installDir, 'string');
    assert.match(String(installDir), /[/\\]versions[/\\]1\.2\.3[/\\]pyapp[/\\][^/\\]+[/\\]pyapp$/);
    assert.match(String(options.runtimeBinaryEnv?.UV_CACHE_DIR), /[/\\]cache[/\\]uv$/);
    assert.doesNotMatch(String(options.runtimeBinaryEnv?.UV_CACHE_DIR), /[/\\]instances[/\\]/);
    assert.equal(options.runtimeBinaryEnv?.CAIRNLY_RUNTIME_VERSION, '1.2.3');
    assert.equal(options.runtimeBinaryEnv?.CAIRNLY_RUNTIME_INSTANCE, 'vscode-extension');
  } finally {
    rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('runtime bootstrap lets the caller override the packaged install dir env', () => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-env-'));
  try {
    const binary = packagedRuntimeBinaryPath({ packageRoot, command: currentVariant.runtimeCommand });
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, '');

    const options = runtimeBootstrapOptions({
      clientName: 'vscode-extension',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      runtimeBinaryPackageRoot: packageRoot,
      runtimeBinaryResourceRoot: null,
      runtimeBinaryEnv: {
        'PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME': '/custom/install/dir',
        UV_CACHE_DIR: '/custom/uv/cache',
      },
    });

    assert.equal(options.runtimeBinaryEnv?.['PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME'], '/custom/install/dir');
    assert.equal(options.runtimeBinaryEnv?.UV_CACHE_DIR, '/custom/uv/cache');
  } finally {
    rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('runtime bootstrap does not require a packaged local install script', () => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-empty-package-'));
  try {
    const options = runtimeBootstrapOptions({
      clientName: 'cli',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      runtimeBinaryPackageRoot: packageRoot,
      runtimeBinaryResourceRoot: null,
    });

    assert.equal(typeof options.repairRuntime, 'function');
  } finally {
    rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('ensureRuntimeInstalled uses official uv installer env and uv tool install args', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-'));
  const previous = captureRuntimeEnv();
  const seen: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];

  try {
    process.env.PATH = '/usr/bin:/bin';
    process.env.CAIRNLY_RUNTIME_HOME = root;
    process.env.PYPI_INDEX_URL = 'https://pypi-mirror.example.test/pypi/simple/';
    process.env.CAIRNLY_RUNTIME_PYPI_INDEX_URL = 'https://packages.example.test/repository/pypi/simple';
    process.env.PYPI_EXTRA_INDEX_URL = 'https://pypi.example.test/simple';
    process.env.RUNTIME_API_GATEWAY_URL = 'https://gateway.example.test';
    process.env.RUNTIME_REGISTRY_URL = 'https://registry.example.test';
    process.env.RUNTIME_SUPABASE_URL = 'https://supabase.example.test';
    process.env.RUNTIME_SUPABASE_ANON_KEY = 'supabase-anon-key-for-runtime';
    process.env.RUNTIME_USER_TIMEZONE = 'Etc/UTC';
    process.env.CAIRNLY_MESH_SECRET = 'mesh-secret-for-runtime';

    const result = await ensureRuntimeInstalled({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      uvVersion: '0.5.10',
      testHooks: {
        downloadText: async (url) => {
          assert.equal(url, `https://astral.sh/uv/0.5.10/install.${process.platform === 'win32' ? 'ps1' : 'sh'}`);
          return '#!/usr/bin/env sh\nexit 0\n';
        },
        runSync: (command, args, options) => {
          seen.push({ command, args, env: options.env });
          if (args[0] === 'tool' && args[1] === 'install') {
            mkdirSync(options.env.UV_TOOL_BIN_DIR!, { recursive: true });
            const runtime = join(options.env.UV_TOOL_BIN_DIR!, 'cairnly-local-runtime');
            writeVersionCommand(runtime, '1.2.3');
          }
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    });

    assert.equal(result.installed, true);
    assert.equal(result.version, '1.2.3');
    assert.equal(seen[0].command, process.platform === 'win32' ? 'powershell.exe' : 'sh');
    assert.equal(seen[0].env.UV_UNMANAGED_INSTALL, join(root, 'uv'));
    assert.equal(seen[0].env.UV_NO_MODIFY_PATH, '1');
    assert.deepEqual(seen[1].args.slice(0, 3), ['tool', 'install', 'cairnly-local-runtime==1.2.3']);
    assert.equal(seen[1].env.UV_INDEX_URL, 'https://pypi-mirror.example.test/pypi/simple/');
    assert.equal(seen[1].env.UV_EXTRA_INDEX_URL, 'https://packages.example.test/repository/pypi/simple');
    assert.equal(seen[1].env.UV_INDEX_STRATEGY, 'first-index');
    assert.equal(seen[1].env.UV_TOOL_DIR, join(root, 'tools'));
    assert.equal(seen[1].env.UV_TOOL_BIN_DIR, join(root, 'tools', 'bin'));
    assert.equal(existsSync(join(root, 'config.json')), false);
    assert.equal(existsSync(join(root, 'versions', '1.2.3', 'config.json')), false);
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntimeInstalled defaults to the pinned Astral uv installer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-pinned-'));
  const previous = captureRuntimeEnv();
  const urls: string[] = [];

  try {
    setRuntimeEnv(root);

    await ensureRuntimeInstalled({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      testHooks: {
        downloadText: async (url) => {
          urls.push(url);
          return '#!/usr/bin/env sh\nexit 0\n';
        },
        runSync: (_command, args, options) => {
          if (args[0] === 'tool' && args[1] === 'install') {
            mkdirSync(options.env.UV_TOOL_BIN_DIR!, { recursive: true });
            const runtime = join(options.env.UV_TOOL_BIN_DIR!, 'cairnly-local-runtime');
            writeVersionCommand(runtime, '1.2.3');
          }
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    });

    assert.equal(urls[0], process.platform === 'win32'
      ? 'https://astral.sh/uv/0.11.11/install.ps1'
      : 'https://astral.sh/uv/0.11.11/install.sh');
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('the uv installer is downloaded with the embedder\'s fetchImpl, not Node\'s fetch', async () => {
  // The desktop passes a fetch that rides Chromium (OS trust store, system
  // proxy). Falling back to Node's global fetch here is what fails behind a
  // TLS-inspecting corporate proxy — the 2026-09-07 CorpLink shape.
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-fetchimpl-'));
  const previous = captureRuntimeEnv();
  const fetched: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('Node fetch must not be used when fetchImpl is supplied');
  }) as typeof fetch;

  try {
    setRuntimeEnv(root);

    await ensureRuntimeInstalled({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      fetchImpl: (async (input: string | URL | Request) => {
        fetched.push(input instanceof Request ? input.url : String(input));
        return new Response('#!/usr/bin/env sh\nexit 0\n', { status: 200 });
      }) as typeof fetch,
      testHooks: {
        runSync: (_command, args, options) => {
          if (args[0] === 'tool' && args[1] === 'install') {
            mkdirSync(options.env.UV_TOOL_BIN_DIR!, { recursive: true });
            const runtime = join(options.env.UV_TOOL_BIN_DIR!, 'cairnly-local-runtime');
            writeVersionCommand(runtime, '1.2.3');
          }
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    });

    assert.equal(fetched.length, 1);
    assert.match(fetched[0], /^https:\/\/astral\.sh\/uv\/[0-9.]+\/install\.(sh|ps1)$/);
  } finally {
    globalThis.fetch = originalFetch;
    restoreRuntimeEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});


test('obsolete runtime configs are deleted only for the active runtime version', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-config-cleanup-'));
  const previous = captureRuntimeEnv();
  try {
    setRuntimeEnv(root);
    for (const path of [
      join(root, 'config.json'),
      join(root, 'versions', '1.0.0', 'config.json'),
      join(root, 'versions', '2.0.0', 'config.json'),
    ]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '{"cairnly_mesh_secret":"obsolete"}');
    }
    assert.equal(removeRuntimeInstallConfigs({
      variant: PROD_VARIANT,
      clientVersion: '2.0.0',
      requiredRuntimeVersion: '2.0.0',
    }), true);
    assert.equal(existsSync(join(root, 'config.json')), false);
    assert.equal(existsSync(join(root, 'versions', '1.0.0', 'config.json')), true);
    assert.equal(existsSync(join(root, 'versions', '2.0.0', 'config.json')), false);
    assert.equal(removeRuntimeInstallConfigs({
      variant: PROD_VARIANT,
      clientVersion: '2.0.0',
      requiredRuntimeVersion: '2.0.0',
    }), false);
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntimeInstalled does not create config for a matching runtime', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-no-config-match-'));
  const previous = captureRuntimeEnv();
  try {
    setRuntimeEnv(root);
    writeRuntimeInstall(root, '1.2.3', '1.2.3');

    const result = await ensureRuntimeInstalled({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      testHooks: {
        runSync: () => {
          throw new Error('install should not run when the existing runtime version matches');
        },
      },
    });

    assert.equal(result.installed, false);
    assert.equal(result.version, '1.2.3');
    assert.equal(existsSync(join(root, 'config.json')), false);
    assert.equal(existsSync(join(root, 'versions', '1.2.3', 'config.json')), false);
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('managed uv without managed-python support is not reused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bootstrap-old-uv-'));
  const previous = captureRuntimeEnv();
  const urls: string[] = [];

  try {
    setRuntimeEnv(root);
    writeUnsupportedManagedUv(root);

    await ensureRuntimeInstalled({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      testHooks: {
        downloadText: async (url) => {
          urls.push(url);
          return '#!/usr/bin/env sh\nexit 0\n';
        },
        runSync: (command, args, options) => {
          if ([command, ...args].some((part) => part.includes('uv-installer'))) {
            writeManagedUv(root);
          }
          if (args[0] === 'tool' && args[1] === 'install') {
            assert.equal(command, join(root, 'uv', process.platform === 'win32' ? 'uv.exe' : 'uv'));
            mkdirSync(options.env.UV_TOOL_BIN_DIR!, { recursive: true });
            const runtime = join(options.env.UV_TOOL_BIN_DIR!, 'cairnly-local-runtime');
            writeVersionCommand(runtime, '1.2.3');
          }
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    });

    assert.equal(urls.length, 1);
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('failed forced same-version repair preserves the existing runtime directories', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-repair-preserve-'));
  const previous = captureRuntimeEnv();
  try {
    setRuntimeEnv(root);
    writeManagedUv(root);
    writeRuntimeInstall(root, '1.2.3', '1.2.3');

    await assert.rejects(
      ensureRuntimeInstalled({
        clientName: 'desktop',
        clientVersion: '1.2.3',
        requiredRuntimeVersion: '1.2.3',
        variant: PROD_VARIANT,
        uvVersion: '0.5.10',
        testHooks: {
          runSync: (_command, args) => {
            if (args[0] === 'tool' && args[1] === 'install') {
              return { status: 1, stdout: '', stderr: 'Could not connect to package index' };
            }
            return { status: 0, stdout: '', stderr: '' };
          },
        },
      }, true),
      /Could not connect to package index/,
    );

    assert.equal(existsSync(join(root, 'tools', 'bin', process.platform === 'win32' ? 'cairnly-local-runtime.exe' : 'cairnly-local-runtime')), true);
    assert.equal(existsSync(join(root, 'tools')), true);
    assert.equal(readFileSync(join(root, 'current-version'), 'utf-8'), '1.2.3\n');
    const launcher = runExecaSync(runtimeLauncherPath({ variant: PROD_VARIANT }), ['--version'], { env: process.env, timeoutMs: 10_000 });
    assert.equal(launcher.status, 0);
    assert.equal(launcher.stdout.trim(), '1.2.3');
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntimeInstalled removes obsolete config during version update', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-no-config-update-'));
  const previous = captureRuntimeEnv();
  const installedPackages: string[] = [];
  try {
    setRuntimeEnv(root);
    process.env.RUNTIME_API_GATEWAY_URL = 'https://gateway.example.test';
    process.env.RUNTIME_REGISTRY_URL = 'https://registry.example.test';
    process.env.RUNTIME_SUPABASE_URL = 'https://supabase.example.test';
    process.env.RUNTIME_SUPABASE_ANON_KEY = 'supabase-anon-key-for-runtime';
    writeManagedUv(root);
    writeRuntimeInstall(root, '1.0.0', '1.0.0');
    writeFileSync(join(root, 'config.json'), JSON.stringify({
      api_gateway_url: 'http://127.0.0.1:8000',
      registry_url: 'http://127.0.0.1:8001',
      auth_service_url: 'http://127.0.0.1:5003',
    }), 'utf-8');

    const result = await ensureRuntimeInstalled({
      clientName: 'desktop',
      clientVersion: '2.0.0',
      requiredRuntimeVersion: '2.0.0',
      uvVersion: '0.5.10',
      testHooks: {
        runSync: (_command, args, options) => {
          if (args[0] === 'tool' && args[1] === 'install') {
            installedPackages.push(args[2]);
            mkdirSync(options.env.UV_TOOL_BIN_DIR!, { recursive: true });
            const runtime = join(options.env.UV_TOOL_BIN_DIR!, 'cairnly-local-runtime');
            writeVersionCommand(runtime, '2.0.0');
          }
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    });

    assert.equal(result.installed, true);
    assert.equal(result.version, '2.0.0');
    assert.deepEqual(installedPackages, ['cairnly-local-runtime==2.0.0']);
    assert.equal(existsSync(join(root, 'config.json')), false);
    assert.equal(existsSync(join(root, 'versions', '2.0.0', 'config.json')), false);
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('failed post-install validation restores current-version to the previous runtime', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-validation-rollback-'));
  const previous = captureRuntimeEnv();
  try {
    setRuntimeEnv(root);
    writeManagedUv(root);
    writeRuntimeInstall(root, '1.0.0', '1.0.0');

    await assert.rejects(
      ensureRuntimeInstalled({
        clientName: 'desktop',
        clientVersion: '2.0.0',
        requiredRuntimeVersion: '2.0.0',
        variant: PROD_VARIANT,
        uvVersion: '0.5.10',
        testHooks: {
          runSync: (_command, args, options) => {
            if (args[0] === 'tool' && args[1] === 'install') {
              mkdirSync(options.env.UV_TOOL_BIN_DIR!, { recursive: true });
              const badRuntime = join(options.env.UV_TOOL_BIN_DIR!, 'cairnly-local-runtime');
              writeVersionCommand(badRuntime, '9.9.9');
            }
            return { status: 0, stdout: '', stderr: '' };
          },
        },
      }, true),
      /Installed runtime version \(9\.9\.9\) did not match the required version \(2\.0\.0\)/,
    );

    assert.equal(readFileSync(join(root, 'current-version'), 'utf-8'), '1.0.0\n');
    const launcher = runExecaSync(runtimeLauncherPath({ variant: PROD_VARIANT }), ['--version'], { env: process.env, timeoutMs: 10_000 });
    assert.equal(launcher.status, 0);
    assert.equal(launcher.stdout.trim(), '1.0.0');
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

test('ensureRuntimeInstalled removes obsolete config when installed version matches', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-no-config-refresh-'));
  const previous = captureRuntimeEnv();
  try {
    setRuntimeEnv(root);
    process.env.RUNTIME_API_GATEWAY_URL = 'https://gateway.example.test';
    process.env.RUNTIME_REGISTRY_URL = 'https://registry.example.test';
    process.env.RUNTIME_SUPABASE_URL = 'https://supabase.example.test';
    process.env.RUNTIME_SUPABASE_ANON_KEY = 'supabase-anon-key-for-runtime';
    process.env.CAIRNLY_MESH_SECRET = 'mesh-secret-for-runtime';
    writeRuntimeInstall(root, '1.2.3', '1.2.3');
    writeFileSync(join(root, 'config.json'), JSON.stringify({
      api_gateway_url: 'http://127.0.0.1:8000',
      registry_url: 'http://127.0.0.1:8001',
      auth_service_url: 'http://127.0.0.1:5003',
    }), 'utf-8');

    const result = await ensureRuntimeInstalled({
      clientName: 'desktop',
      clientVersion: '1.2.3',
      requiredRuntimeVersion: '1.2.3',
      testHooks: {
        runSync: () => {
          throw new Error('install should not run when the existing runtime version matches');
        },
      },
    });

    assert.equal(result.installed, false);
    assert.equal(result.version, '1.2.3');
    assert.equal(existsSync(join(root, 'config.json')), false);
    assert.equal(existsSync(join(root, 'versions', '1.2.3', 'config.json')), false);
  } finally {
    restoreRuntimeEnv(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

function captureRuntimeEnv(): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH,
    CAIRNLY_HOME: process.env.CAIRNLY_HOME,
    CAIRNLY_DATA_DIR: process.env.CAIRNLY_DATA_DIR,
    CAIRNLY_RUNTIME_HOME: process.env.CAIRNLY_RUNTIME_HOME,
    CAIRNLY_LOG_DIR: process.env.CAIRNLY_LOG_DIR,
    CAIRNLY_RUNTIME_LOG_DIR: process.env.CAIRNLY_RUNTIME_LOG_DIR,
    CAIRNLY_RUNTIME_INSTANCE_DIR: process.env.CAIRNLY_RUNTIME_INSTANCE_DIR,
    CAIRNLY_RUNTIME_LOG_ID: process.env.CAIRNLY_RUNTIME_LOG_ID,
    CAIRNLY_RUNTIME_PLATFORM_KEY: process.env.CAIRNLY_RUNTIME_PLATFORM_KEY,
    CAIRNLY_RUNTIME_CONFIG: process.env.CAIRNLY_RUNTIME_CONFIG,
    PYPI_INDEX_URL: process.env.PYPI_INDEX_URL,
    CAIRNLY_RUNTIME_PYPI_INDEX_URL: process.env.CAIRNLY_RUNTIME_PYPI_INDEX_URL,
    PYPI_EXTRA_INDEX_URL: process.env.PYPI_EXTRA_INDEX_URL,
    API_GATEWAY_URL: process.env.API_GATEWAY_URL,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
    DEV_MODE: process.env.DEV_MODE,
    REGISTRY_URL: process.env.REGISTRY_URL,
    RUNTIME_API_GATEWAY_URL: process.env.RUNTIME_API_GATEWAY_URL,
    RUNTIME_REGISTRY_URL: process.env.RUNTIME_REGISTRY_URL,
    RUNTIME_SUPABASE_URL: process.env.RUNTIME_SUPABASE_URL,
    RUNTIME_SUPABASE_ANON_KEY: process.env.RUNTIME_SUPABASE_ANON_KEY,
    RUNTIME_WEB_CLIENT_BFF_URL: process.env.RUNTIME_WEB_CLIENT_BFF_URL,
    RUNTIME_INTERNET_PROBE_URL: process.env.RUNTIME_INTERNET_PROBE_URL,
    RUNTIME_USER_TIMEZONE: process.env.RUNTIME_USER_TIMEZONE,
    WEB_CLIENT_BFF_URL: process.env.WEB_CLIENT_BFF_URL,
    CAIRNLY_PUBLIC_SECRETS_URL: process.env.CAIRNLY_PUBLIC_SECRETS_URL,
    CAIRNLY_DESKTOP_SECRETS_URL: process.env.CAIRNLY_DESKTOP_SECRETS_URL,
    DESKTOP_SECRETS_URL: process.env.DESKTOP_SECRETS_URL,
    CAIRNLY_DESKTOP_UPDATE_SECRETS_URL: process.env.CAIRNLY_DESKTOP_UPDATE_SECRETS_URL,
    DESKTOP_UPDATE_SECRETS_URL: process.env.DESKTOP_UPDATE_SECRETS_URL,
    CAIRNLY_PUBLIC_SECRETS_KEY: process.env.CAIRNLY_PUBLIC_SECRETS_KEY,
    CAIRNLY_DESKTOP_SECRETS_KEY: process.env.CAIRNLY_DESKTOP_SECRETS_KEY,
    DESKTOP_SECRETS_KEY: process.env.DESKTOP_SECRETS_KEY,
    CAIRNLY_DESKTOP_UPDATE_SECRETS_KEY: process.env.CAIRNLY_DESKTOP_UPDATE_SECRETS_KEY,
    DESKTOP_UPDATE_SECRETS_KEY: process.env.DESKTOP_UPDATE_SECRETS_KEY,
    SECRETS_KEY: process.env.SECRETS_KEY,
    CAIRNLY_PUBLIC_SECRETS_KEY_ENCODING: process.env.CAIRNLY_PUBLIC_SECRETS_KEY_ENCODING,
    CAIRNLY_MESH_SECRET: process.env.CAIRNLY_MESH_SECRET,
    UV_BIN: process.env.UV_BIN,
    UV_INDEX_STRATEGY: process.env.UV_INDEX_STRATEGY,
  };
}

function setRuntimeEnv(root: string): void {
  process.env.PATH = '/usr/bin:/bin';
  process.env.CAIRNLY_HOME = `${root}-cairnly-home`;
  process.env.CAIRNLY_RUNTIME_HOME = root;
  delete process.env.CAIRNLY_DATA_DIR;
  delete process.env.CAIRNLY_LOG_DIR;
  delete process.env.CAIRNLY_RUNTIME_LOG_DIR;
  delete process.env.CAIRNLY_RUNTIME_INSTANCE_DIR;
  delete process.env.CAIRNLY_RUNTIME_LOG_ID;
  delete process.env.CAIRNLY_RUNTIME_PLATFORM_KEY;
  delete process.env.CAIRNLY_RUNTIME_CONFIG;
  process.env.PYPI_INDEX_URL = 'https://pypi-mirror.example.test/pypi/simple/';
  process.env.CAIRNLY_RUNTIME_PYPI_INDEX_URL = 'https://packages.example.test/repository/pypi/simple';
  process.env.PYPI_EXTRA_INDEX_URL = 'https://pypi.example.test/simple';
  delete process.env.API_GATEWAY_URL;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.DEV_MODE;
  delete process.env.REGISTRY_URL;
  delete process.env.RUNTIME_API_GATEWAY_URL;
  delete process.env.RUNTIME_REGISTRY_URL;
  delete process.env.RUNTIME_SUPABASE_URL;
  delete process.env.RUNTIME_SUPABASE_ANON_KEY;
  delete process.env.RUNTIME_WEB_CLIENT_BFF_URL;
  delete process.env.RUNTIME_INTERNET_PROBE_URL;
  process.env.RUNTIME_USER_TIMEZONE = 'Etc/UTC';
  delete process.env.WEB_CLIENT_BFF_URL;
  delete process.env.CAIRNLY_PUBLIC_SECRETS_URL;
  delete process.env.CAIRNLY_DESKTOP_SECRETS_URL;
  delete process.env.DESKTOP_SECRETS_URL;
  delete process.env.CAIRNLY_DESKTOP_UPDATE_SECRETS_URL;
  delete process.env.DESKTOP_UPDATE_SECRETS_URL;
  delete process.env.CAIRNLY_PUBLIC_SECRETS_KEY;
  delete process.env.CAIRNLY_DESKTOP_SECRETS_KEY;
  delete process.env.DESKTOP_SECRETS_KEY;
  delete process.env.CAIRNLY_DESKTOP_UPDATE_SECRETS_KEY;
  delete process.env.DESKTOP_UPDATE_SECRETS_KEY;
  delete process.env.SECRETS_KEY;
  delete process.env.CAIRNLY_PUBLIC_SECRETS_KEY_ENCODING;
  delete process.env.CAIRNLY_MESH_SECRET;
  delete process.env.UV_BIN;
  delete process.env.UV_INDEX_STRATEGY;
}

function restoreRuntimeEnv(previous: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function writeExecutable(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, 'utf-8');
  chmodSync(path, 0o755);
}

function writeManagedUv(root: string): void {
  writeVersionCommand(join(root, 'uv', 'uv'), 'uv 0.11.11', '--managed-python');
}

function writeUnsupportedManagedUv(root: string): void {
  writeVersionCommand(join(root, 'uv', 'uv'), 'uv 0.5.10', 'Usage: uv tool install --python <PYTHON> <PACKAGE>');
}

function writeRuntimeInstall(root: string, version: string, reportedVersion: string): void {
  writeVersionCommand(join(root, 'tools', 'bin', 'cairnly-local-runtime'), reportedVersion);
  writeFileSync(join(root, 'current-version'), `${version}\n`, 'utf-8');
  if (process.platform === 'win32') {
    writeRuntimeLauncher({ clientName: 'desktop', clientVersion: version, variant: PROD_VARIANT, requiredRuntimeVersion: version });
    return;
  }
  writeExecutable(
    join(root, 'bin', 'cairnly-local-runtime'),
    [
      '#!/usr/bin/env sh',
      'set -eu',
      `ROOT="\${CAIRNLY_RUNTIME_HOME:-${root}}"`,
      'exec "$ROOT/tools/bin/cairnly-local-runtime" "$@"',
      '',
    ].join('\n'),
  );
}
