import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

import {
  assertFastMcpPackageAlignment,
  assertChannelMetadataIsClean,
  buildTasks,
  checkReleaseEnv,
  checkVersions,
  currentVersionBinaryRegex,
  currentVersionWheelRegex,
  desktopBuildJobs,
  desktopRuntimePlatformKeys,
  artifactFilenameWithoutSpaces,
  isDesktopPublishArtifact,
  loadInfraEnv,
  macUpdaterMetadataFilename,
  packageMacJobsConcurrently,
  normalizeDesktopReleaseArtifacts,
  normalizeReleaseChannel,
  parseArgs,
  prepareBootstrapAssets,
  redact,
  releaseEnv,
  releaseEnvSummary,
  replacementMap,
  runtimeBinaryPackageDirs,
  runtimeBinaryTargets,
  selectDesktopPublishFiles,
  selectWheel,
  validateBuildSelection,
  verifyStagedRuntimeBinaries,
  writeMacUpdaterMetadataSnapshots,
  desktopUpdateFeedProvider,
} from '../release.mjs';
import {
  SUPPORTED_PREREQ_TARGETS,
  prereqExtension,
  resolvePrereqArchiveType,
  resolvePrereqUpstreamUrl,
  validatePrereqTarget,
  validatePrereqsLock,
} from '../prereq-artifacts.mjs';
import { isolationCheck } from '../release-cli.mjs';
import {
  runtimeUvIndexArgs,
  runtimeWheelPythonPlatform,
  runtimeWheelTargets,
  verifyRuntimeWheels,
} from '../runtime-wheels.mjs';
import {
  applyReleaseVersions,
  artifactStorageChannel,
  dateVersion,
  formatEnv,
  isPrereleaseVersion,
  isoReleaseDate,
  nextScheduledReleaseDate,
  resolveReleaseVersions,
  toPep440Version,
  usesPrereleaseVersions,
  vscodeExtensionMetadataForChannel,
} from '../resolve-release-versions.mjs';
import {
  archiveOfflineRuntimePackages,
  OFFLINE_RUNTIME_UNARCHIVED_PACKAGES,
  offlineRuntimeImageMetadata,
  shouldArchiveOfflineRuntimePackages,
  trimOfflineRuntimeImage,
  buildPyAppEnv,
  cargoTargetForPlatformKey,
  compileOfflineRuntimeBytecode,
  copyConstraintsToRequirements,
  installOfflineRuntimeDependencies,
  materializeOfflineRuntimeScripts,
  needsZig,
  offlineBundleSpawnEnv,
  offlineRuntimeImagePaths,
  parseArgs as parseRuntimePyappArgs,
  patchPyappSource,
  prefetchRemoteDistributionForBuild,
  resolveCargoSubcommand,
  resolveOfflineRuntimeBytecodePython,
  shouldResolveRustTargetForBuild,
  stageRuntimePyapp,
} from '../build-runtime-pyapp.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function pyprojectVersion(path) {
  const match = readFileSync(path, 'utf8').match(/^version\s*=\s*"([^"]+)"/m);
  return match?.[1] ?? null;
}

function pythonModuleVersion(path) {
  const match = readFileSync(path, 'utf8').match(/^__version__\s*=\s*"([^"]+)"/m);
  return match?.[1] ?? null;
}

function pyprojectDependenciesBlock(source) {
  return source.match(/^dependencies\s*=\s*\[([\s\S]*?)^\]/m)?.[1] ?? '';
}

function assertRuntimeVendorsSdk(pyproject) {
  assert.match(
    pyproject,
    /\[tool\.hatch\.build\.hooks\.custom\]\s+path\s*=\s*"hatch_build\.py"/,
    'runtime wheel must use the custom Hatch build hook',
  );
  const buildHook = readFileSync(join(root, 'apps', 'runtime', 'hatch_build.py'), 'utf8');
  assert.match(
    buildHook,
    /force_include\[str\(sdk_root\)\]\s*=\s*"cairnly_sdk"/,
    'runtime wheel build hook must vendor the SDK package',
  );
}

function requirementLinesWithoutComments(source) {
  return source
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
}

function requirementVersion(requirements, packageName) {
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return requirements.match(new RegExp(`^${escaped}==([^\\s;]+)`, 'im'))?.[1] ?? null;
}

function lockedPackageVersions(lockfile) {
  const versions = new Map();
  for (const packageBlock of lockfile.split(/\n(?=\[\[package\]\]\n)/)) {
    const name = packageBlock.match(/^\[\[package\]\]\nname = "([^"]+)"/m)?.[1];
    const version = packageBlock.match(/^version = "([^"]+)"/m)?.[1];
    if (!name || !version) continue;
    const normalizedName = name.toLowerCase().replace(/[-_.]+/g, '-');
    const packageVersions = versions.get(normalizedName) ?? new Set();
    packageVersions.add(version);
    versions.set(normalizedName, packageVersions);
  }
  return versions;
}

function releaseVersionFromPep440(value) {
  return String(value || '').replace(/(\d+)b(\d+)$/, '$1-beta.$2');
}

function sleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function validReleaseEnv(overrides = {}) {
  return {
    RUNTIME_API_GATEWAY_URL: 'https://gateway.example.test',
    RUNTIME_REGISTRY_URL: 'https://registry.example.test',
    RUNTIME_SUPABASE_URL: 'https://supabase.example.test',
    RUNTIME_SUPABASE_ANON_KEY: 'supabase-anon-key-value',
    WEB_CLIENT_URL: 'https://web.example.test',
    WEB_CLIENT_BFF_URL: 'https://bff.example.test',
    PYPI_INDEX_URL: 'https://pypi-primary.example.test/simple/',
    ARTIFACT_BASE_URL: 'https://artifacts.example.test/ai_tools',
    CAIRNLY_UPDATE_GITHUB_OWNER: 'example-org',
    ...overrides,
  };
}

function withTempReleaseDir(files, fn) {
  const releaseDir = mkdtempSync(join(tmpdir(), 'cairnly-release-files-'));
  try {
    for (const file of files) {
      writeFileSync(join(releaseDir, file), '');
    }
    return fn(releaseDir);
  } finally {
    rmSync(releaseDir, { recursive: true, force: true });
  }
}

function withTempArtifactsDir(files, fn) {
  const artifactsDir = mkdtempSync(join(tmpdir(), 'cairnly-artifacts-'));
  try {
    for (const file of files) {
      writeFileSync(join(artifactsDir, file), '');
    }
    return fn(artifactsDir);
  } finally {
    rmSync(artifactsDir, { recursive: true, force: true });
  }
}

function captureThrown(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail('Expected function to throw');
}

test('managed prereq lock validates against schema and supported target matrix', () => {
  const lockPath = join(root, 'release', 'prereqs.lock.json');
  const schemaPath = join(root, 'release', 'prereqs.schema.json');
  const lock = readJson(lockPath);
  const schema = readJson(schemaPath);
  const ajv = new Ajv2020({ allErrors: true });
  const validate = ajv.compile(schema);

  assert.equal(validate(lock), true, JSON.stringify(validate.errors, null, 2));
  validatePrereqsLock(lock, lockPath);

  for (const name of ['uv', 'node', 'git', 'python']) {
    assert.deepEqual(lock[name].platforms, SUPPORTED_PREREQ_TARGETS);
  }
});

test('managed prereq URL and archive type coverage includes every supported target', () => {
  const lock = readJson(join(root, 'release', 'prereqs.lock.json'));
  for (const name of ['uv', 'node', 'git', 'python']) {
    for (const target of SUPPORTED_PREREQ_TARGETS) {
      assert.equal(validatePrereqTarget(target), target);
      const url = resolvePrereqUpstreamUrl(name, lock[name].version, target, lock[name].tag || '');
      const archiveType = resolvePrereqArchiveType(name, target);
      assert.ok(url, `${name} ${target} needs an upstream URL`);
      assert.equal(prereqExtension(name, target), archiveType);
      if (
        `${name}-${target}` === 'uv-win32-x64' ||
        `${name}-${target}` === 'uv-win32-arm64' ||
        `${name}-${target}` === 'node-win32-x64' ||
        `${name}-${target}` === 'node-win32-arm64'
      ) {
        assert.equal(archiveType, 'zip');
        assert.match(url, /\.zip$/);
      } else if (`${name}-${target}` === 'node-linux-x64' || `${name}-${target}` === 'node-linux-arm64') {
        assert.equal(archiveType, 'tar.xz');
        assert.match(url, /\.tar\.xz$/);
      } else {
        assert.equal(archiveType, 'tar.gz');
        assert.match(url, /\.tar\.gz$/);
      }
    }
  }
  assert.throws(() => validatePrereqTarget('linux-s390x'), /unsupported target/);
});

test('managed Python prerequisites use stripped production distributions on every target', () => {
  const lock = readJson(join(root, 'release', 'prereqs.lock.json'));
  for (const target of SUPPORTED_PREREQ_TARGETS) {
    const url = resolvePrereqUpstreamUrl('python', lock.python.version, target, lock.python.tag);
    assert.match(url, /-install_only_stripped\.tar\.gz$/);
    assert.doesNotMatch(url, /-(?:debug|noopt)-full\./);
  }
});

test('release script exposes the expected graph-aware build tasks', () => {
  assert.deepEqual(
    buildTasks().map((task) => task.name),
    ['cli', 'desktop', 'vscode', 'runtime', 'sdk'],
  );
  assert.deepEqual(
    buildTasks(null, 'desktop').map((task) => task.name),
    ['cli', 'vscode', 'runtime', 'sdk'],
  );
});

// Staging a macOS launcher ad-hoc signs it with codesign, which only macOS
// has. These tests are about the manifests, so a stand-in records the call on
// any host (CI runs them on Linux).
function fakeCodesign() {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-fake-codesign-'));
  const log = join(dir, 'calls.txt');
  writeFileSync(join(dir, 'codesign'), `#!/bin/sh\necho "$@" >> "${log}"\n`, { mode: 0o755 });
  return { dir, log, path: `${dir}${delimiter}${process.env.PATH}` };
}

test('runtime PyApp staging writes package manifests for the active platform', async () => {
  const codesign = fakeCodesign();
  const binarySourceDir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-binary-source-'));
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-binary-package-'));
  const outputRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-binary-output-'));
  try {
    const inputBinary = join(binarySourceDir, 'cairnly-local-runtime');
    const variantPath = join(packageRoot, 'variant.json');
    writeFileSync(inputBinary, 'fake-runtime-binary');
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: 'pkg', version: '1.2.3-beta.4' }));
    writeFileSync(variantPath, JSON.stringify({ runtimeCommand: 'cairnly-local-runtime-beta' }));
    mkdirSync(join(packageRoot, 'runtime-bin', 'linux-x64'), { recursive: true });
    writeFileSync(join(packageRoot, 'runtime-bin', 'README.md'), 'keep me\n');
    writeFileSync(join(packageRoot, 'runtime-bin', 'linux-x64', 'cairnly-local-runtime'), 'stale');
    writeFileSync(join(packageRoot, 'runtime-bin', 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      platforms: {
        'linux-x64': {
          path: 'linux-x64/cairnly-local-runtime',
          sha256: 'stale',
          size: 5,
        },
      },
    }));

    const result = await stageRuntimePyapp({
      inputBinary,
      outputDir: outputRoot,
      packageDirs: [packageRoot],
      platform: 'darwin',
      arch: 'arm64',
      runtimeVersion: '1.2.3b4',
      packageVersion: '1.2.3-beta.4',
      indexUrl: 'https://pypi.example.test/simple',
      extraIndexUrl: 'null',
      distributionSource: 'https://artifacts.example.test/binaries/python/3.12.7/darwin-arm64.tar.gz',
      distributionPathPrefix: 'python',
      uvEnabled: true,
      uvSource: 'https://artifacts.example.test/binaries/uv/0.11.11/darwin-arm64.tar.gz',
      env: {
        VERSION: '1.2.3-beta.4',
        CAIRNLY_VARIANT_FILE: variantPath,
        PATH: codesign.path,
      },
    });

    const stagedBinary = join(packageRoot, 'runtime-bin', 'darwin-arm64', 'cairnly-local-runtime-beta');
    assert.match(readFileSync(codesign.log, 'utf8'), /--force --sign - .*cairnly-local-runtime-beta/, 'a macOS launcher is ad-hoc signed');
    const manifest = readJson(join(packageRoot, 'runtime-bin', 'manifest.json'));
    assert.equal(result.executableName, 'cairnly-local-runtime-beta');
    assert.equal(existsSync(stagedBinary), true);
    assert.equal(existsSync(join(packageRoot, 'runtime-bin', 'README.md')), true);
    assert.equal(existsSync(join(packageRoot, 'runtime-bin', 'linux-x64')), false);
    assert.equal(manifest.runtimeVersion, '1.2.3-beta.4');
    assert.equal(manifest.runtimePackageVersion, '1.2.3b4');
    assert.equal(manifest.packageVersion, '1.2.3-beta.4');
    assert.equal(manifest.builder, 'pyapp');
    assert.equal(manifest.installModel.indexUrl, 'https://pypi.example.test/simple');
    assert.equal(manifest.installModel.extraIndexUrl, null);
    assert.equal(manifest.platforms['linux-x64'], undefined);
    assert.equal(manifest.platforms['darwin-arm64'].path, 'darwin-arm64/cairnly-local-runtime-beta');
    assert.equal(manifest.platforms['darwin-arm64'].size, 'fake-runtime-binary'.length);
    assert.match(manifest.platforms['darwin-arm64'].sha256, /^[a-f0-9]{64}$/);
    assert.equal(
      manifest.platforms['darwin-arm64'].installModel.project.indexUrl,
      'https://pypi.example.test/simple',
    );
    assert.equal(manifest.platforms['darwin-arm64'].installModel.project.source, 'index');
    assert.equal(
      manifest.platforms['darwin-arm64'].installModel.distribution.kind,
      'embedded-remote',
    );
    assert.equal(
      manifest.platforms['darwin-arm64'].installModel.distribution.source,
      'https://artifacts.example.test/binaries/python/3.12.7/darwin-arm64.tar.gz',
    );
    assert.equal(
      manifest.platforms['darwin-arm64'].installModel.uv.source,
      'https://artifacts.example.test/binaries/uv/0.11.11/darwin-arm64.tar.gz',
    );
  } finally {
    rmSync(binarySourceDir, { recursive: true, force: true });
    rmSync(packageRoot, { recursive: true, force: true });
    rmSync(outputRoot, { recursive: true, force: true });
    rmSync(codesign.dir, { recursive: true, force: true });
  }
});

test('runtime PyApp package manifest keeps per-platform embedded project entries', async () => {
  const codesign = fakeCodesign();
  const binarySourceDir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-platform-links-source-'));
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-platform-links-package-'));
  const outputRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-platform-links-output-'));
  try {
    const inputBinary = join(binarySourceDir, 'cairnly-local-runtime');
    const projectPath = join(binarySourceDir, 'cairnly_local_runtime-1.2.3b4-py3-none-any.whl');
    writeFileSync(inputBinary, 'fake-runtime-binary');
    writeFileSync(projectPath, 'fake-runtime-wheel');
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: 'pkg', version: '1.2.3-beta.4' }));

    const common = {
      inputBinary,
      outputDir: outputRoot,
      packageDirs: [packageRoot],
      runtimeVersion: '1.2.3b4',
      packageVersion: '1.2.3-beta.4',
      projectPath,
      indexUrl: 'https://pypi.example.test/simple',
      extraIndexUrl: 'null',
      distributionPathPrefix: 'python',
      uvEnabled: true,
      preservePackageRuntimeBin: true,
      env: {
        VERSION: '1.2.3-beta.4',
        PATH: codesign.path,
      },
    };

    await stageRuntimePyapp({
      ...common,
      platform: 'darwin',
      arch: 'arm64',
      distributionSource: 'https://artifacts.example.test/binaries/python/3.12.7/darwin-arm64.tar.gz',
      uvSource: 'https://artifacts.example.test/binaries/uv/0.11.11/darwin-arm64.tar.gz',
    });
    await stageRuntimePyapp({
      ...common,
      platform: 'linux',
      arch: 'arm64',
      distributionSource: 'https://artifacts.example.test/binaries/python/3.12.7/linux-arm64.tar.gz',
      uvSource: 'https://artifacts.example.test/binaries/uv/0.11.11/linux-arm64.tar.gz',
    });

    const manifest = readJson(join(packageRoot, 'runtime-bin', 'manifest.json'));
    assert.equal(manifest.installModel.source, 'embedded-wheel');
    assert.equal(manifest.installModel.indexUrl, 'https://pypi.example.test/simple');
    assert.deepEqual(
      manifest.platforms['darwin-arm64'].installModel.project.source,
      'embedded-wheel',
    );
    assert.equal(
      manifest.platforms['darwin-arm64'].installModel.distribution.kind,
      'embedded-remote',
    );
    assert.deepEqual(
      manifest.platforms['linux-arm64'].installModel.project.source,
      'embedded-wheel',
    );
    assert.equal(
      manifest.platforms['linux-arm64'].installModel.distribution.kind,
      'embedded-remote',
    );
  } finally {
    rmSync(binarySourceDir, { recursive: true, force: true });
    rmSync(packageRoot, { recursive: true, force: true });
    rmSync(outputRoot, { recursive: true, force: true });
    rmSync(codesign.dir, { recursive: true, force: true });
  }
});

test('runtime PyApp package manifest can opt out of embedded remote Python', async () => {
  const binarySourceDir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-remote-python-source-'));
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-remote-python-package-'));
  const outputRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-remote-python-output-'));
  try {
    const inputBinary = join(binarySourceDir, 'cairnly-local-runtime');
    const projectPath = join(binarySourceDir, 'cairnly_local_runtime-1.2.3b4-py3-none-any.whl');
    writeFileSync(inputBinary, 'fake-runtime-binary');
    writeFileSync(projectPath, 'fake-runtime-wheel');
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: 'pkg', version: '1.2.3-beta.4' }));

    await stageRuntimePyapp({
      inputBinary,
      outputDir: outputRoot,
      packageDirs: [packageRoot],
      platform: 'linux',
      arch: 'arm64',
      runtimeVersion: '1.2.3b4',
      packageVersion: '1.2.3-beta.4',
      projectPath,
      indexUrl: 'https://pypi.example.test/simple',
      extraIndexUrl: 'null',
      distributionSource: 'https://artifacts.example.test/binaries/python/3.12.7/linux-arm64.tar.gz',
      distributionEmbed: false,
      distributionPathPrefix: 'python',
      uvEnabled: true,
      uvSource: 'https://artifacts.example.test/binaries/uv/0.11.11/linux-arm64.tar.gz',
      env: {
        VERSION: '1.2.3-beta.4',
      },
    });

    const manifest = readJson(join(packageRoot, 'runtime-bin', 'manifest.json'));
    assert.equal(
      manifest.platforms['linux-arm64'].installModel.distribution.kind,
      'remote',
    );
  } finally {
    rmSync(binarySourceDir, { recursive: true, force: true });
    rmSync(packageRoot, { recursive: true, force: true });
    rmSync(outputRoot, { recursive: true, force: true });
  }
});

test('runtime PyApp managed defaults use inventory uv URL with upstream artifact name', async () => {
  const binarySourceDir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-managed-source-'));
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-managed-package-'));
  const outputRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-managed-output-'));
  try {
    const inputBinary = join(binarySourceDir, 'cairnly-local-runtime');
    const projectPath = join(binarySourceDir, 'cairnly_local_runtime-1.2.3b4-py3-none-any.whl');
    writeFileSync(inputBinary, 'fake-runtime-binary');
    writeFileSync(projectPath, 'fake-runtime-wheel');
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: 'pkg', version: '1.2.3-beta.4' }));

    await stageRuntimePyapp({
      inputBinary,
      outputDir: outputRoot,
      packageDirs: [packageRoot],
      platform: 'linux',
      arch: 'arm64',
      runtimeVersion: '1.2.3b4',
      packageVersion: '1.2.3-beta.4',
      projectPath,
      artifactBaseUrl: 'https://artifacts.example.test/ai-tools',
      indexUrl: 'https://pypi.example.test/simple',
      extraIndexUrl: 'null',
      env: {
        VERSION: '1.2.3-beta.4',
      },
    });

    const manifest = readJson(join(packageRoot, 'runtime-bin', 'manifest.json'));
    const distribution = manifest.platforms['linux-arm64'].installModel.distribution;
    const project = manifest.platforms['linux-arm64'].installModel.project;
    const uv = manifest.platforms['linux-arm64'].installModel.uv;
    assert.equal(project.source, 'embedded-wheel');
    assert.equal(distribution.kind, 'embedded-remote');
    assert.equal(
      distribution.source,
      'https://artifacts.example.test/ai-tools/binaries/python/3.12.14/cpython-3.12.14+20260825-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz',
    );
    // uv is hosted under its upstream archive name so PyApp's stock build.rs
    // bakes the right value with no patch.
    assert.equal(
      uv.source,
      'https://artifacts.example.test/ai-tools/binaries/uv/0.11.11/uv-aarch64-unknown-linux-gnu.tar.gz',
    );
    assert.equal(uv.artifactName, 'uv-aarch64-unknown-linux-gnu.tar.gz');
  } finally {
    rmSync(binarySourceDir, { recursive: true, force: true });
    rmSync(packageRoot, { recursive: true, force: true });
    rmSync(outputRoot, { recursive: true, force: true });
  }
});

test('runtime PyApp source builds keep upstream-named uv handling while preserving dependency pins', async () => {
  const sourceDir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-source-nopatch-'));
  const outputRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-source-nopatch-output-'));
  const uvBuildRs = [
    'fn set_uv_source() {',
    '    let source = String::from("https://artifacts.example.test/ai-tools/binaries/uv/0.11.11/uv-aarch64-unknown-linux-gnu.tar.gz");',
    '    set_runtime_variable("PYAPP__UV_ARTIFACT_NAME", filename_from_url(&source));',
    '}',
    '',
  ].join('\n');
  const originalBuildRs = pyappBuildRsProjectPathFixture(uvBuildRs);
  try {
    mkdirSync(join(sourceDir, 'src'), { recursive: true });
    writeFileSync(join(sourceDir, 'Cargo.toml'), '[package]\nname = "pyapp"\nversion = "0.0.0"\nedition = "2021"\n');
    writeFileSync(join(sourceDir, 'build.rs'), originalBuildRs);
    writeFileSync(join(sourceDir, 'src', 'distribution.rs'), pyappDistributionEmbeddedWheelFixture());

    await stageRuntimePyapp({
      pyappSourceDir: sourceDir,
      outputDir: outputRoot,
      platform: 'linux',
      arch: 'arm64',
      runtimeVersion: '1.2.3b4',
      packageVersion: '1.2.3-beta.4',
      artifactBaseUrl: 'https://artifacts.example.test/ai-tools',
      indexUrl: 'https://pypi.example.test/simple',
      extraIndexUrl: 'null',
      uvSource: 'https://artifacts.example.test/ai-tools/binaries/uv/0.11.11/uv-aarch64-unknown-linux-gnu.tar.gz',
      uvArtifactName: 'uv-aarch64-unknown-linux-gnu.tar.gz',
      offlineBundle: false,
      dryRun: true,
      skipPackageCopy: true,
      env: {
        VERSION: '1.2.3-beta.4',
      },
    });

    const buildRs = readFileSync(join(sourceDir, 'build.rs'), 'utf8');
    // The embedded-wheel install path is patched, but uv source handling stays
    // on PyApp's stock build.rs path.
    assert.match(buildRs, /CAIRNLY_PROJECT_PATH_DEPENDENCY_FILE_PATCH/);
    assert.match(buildRs, /set_runtime_variable\("PYAPP__UV_ARTIFACT_NAME", filename_from_url\(&source\)\);/);
    assert.doesNotMatch(buildRs, /env::var\("PYAPP__UV_ARTIFACT_NAME"\)/);
    assert.match(readFileSync(join(sourceDir, 'src', 'distribution.rs'), 'utf8'), /CAIRNLY_EMBEDDED_WHEEL_CONSTRAINT_PATCH/);
  } finally {
    rmSync(sourceDir, { recursive: true, force: true });
    rmSync(outputRoot, { recursive: true, force: true });
  }
});

test('runtime PyApp rejects a uv source whose filename is not the upstream archive name', async () => {
  const outputRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-uv-mismatch-output-'));
  try {
    await assert.rejects(
      stageRuntimePyapp({
        outputDir: outputRoot,
        platform: 'linux',
        arch: 'arm64',
        runtimeVersion: '1.2.3b4',
        packageVersion: '1.2.3-beta.4',
        artifactBaseUrl: 'https://artifacts.example.test/ai-tools',
        indexUrl: 'https://pypi.example.test/simple',
        extraIndexUrl: 'null',
        // Inventory-style filename that does NOT match the upstream uv name.
        uvSource: 'https://artifacts.example.test/ai-tools/binaries/uv/0.11.11/linux-arm64.tar.gz',
        uvArtifactName: 'uv-aarch64-unknown-linux-gnu.tar.gz',
        offlineBundle: false,
        dryRun: true,
        skipPackageCopy: true,
        env: { VERSION: '1.2.3-beta.4' },
      }),
      /must match the upstream uv archive name/,
    );
  } finally {
    rmSync(outputRoot, { recursive: true, force: true });
  }
});

test('runtime PyApp build env embeds runtime wheel without cairnly-sdk refresh', () => {
  const env = buildPyAppEnv(
    {
      env: {},
      runtimeVersion: '1.2.3b4',
      indexUrl: 'https://pypi.example.test/simple',
      extraIndexUrl: 'null',
      projectPath: '/tmp/cairnly_local_runtime-1.2.3b4-py3-none-any.whl',
      pythonVersion: '3.12',
      uvEnabled: true,
    },
    '/tmp/runtime-requirements.txt',
  );

  assert.equal(
    env.PYAPP_PIP_EXTRA_ARGS,
    '--only-binary :all: --index-url https://pypi.example.test/simple',
  );
  assert.equal(env.PYAPP_PROJECT_PATH, '/tmp/cairnly_local_runtime-1.2.3b4-py3-none-any.whl');
  assert.equal(env.PYAPP_EXPOSE_PIP, 'true');
  assert.doesNotMatch(env.PYAPP_PIP_EXTRA_ARGS, /cairnly-sdk/);
  assert.doesNotMatch(env.PYAPP_PIP_EXTRA_ARGS, /--refresh-package/);
  assert.doesNotMatch(env.PYAPP_PIP_EXTRA_ARGS, /cairnly-local-runtime/);
});

test('runtime PyApp offline build env skips every first-run installer and index', () => {
  const env = buildPyAppEnv(
    {
      env: {},
      runtimeVersion: '1.2.3b4',
      indexUrl: 'https://pypi.example.test/simple',
      extraIndexUrl: 'https://pypi-internal.example.test/simple',
      projectPath: '/tmp/cairnly_local_runtime-1.2.3b4-py3-none-any.whl',
      pyappDistributionPath: '/tmp/offline-runtime-image-darwin-arm64.tar.gz',
      distributionPathPrefix: 'python',
      distributionPythonPath: 'bin/python3',
      distributionEmbed: true,
      pythonVersion: '3.12',
      uvEnabled: false,
      offlineBundle: true,
    },
    '/tmp/runtime-requirements.txt',
  );

  assert.equal(env.PYAPP_DISTRIBUTION_PATH, '/tmp/offline-runtime-image-darwin-arm64.tar.gz');
  assert.equal(env.PYAPP_FULL_ISOLATION, 'true');
  assert.equal(env.PYAPP_SKIP_INSTALL, 'true');
  assert.equal(env.PYAPP_PROJECT_PATH, undefined);
  assert.equal(env.PYAPP_PROJECT_DEPENDENCY_FILE, '');
  assert.equal(env.PYAPP_UV_ENABLED, undefined);
  assert.equal(env.PYAPP_UV_SOURCE, undefined);
  assert.equal(env.PYAPP_PIP_EXTRA_ARGS, '--no-index');
});

test('runtime PyApp offline dependency install retries a transient mirror failure', async () => {
  const uvArgs = [
    'pip',
    'install',
    '--index',
    'https://pypi-primary.example.test/simple/',
    '--default-index',
    'https://pypi.example.test/simple',
  ];
  const attempts = [];
  const delays = [];

  await installOfflineRuntimeDependencies(uvArgs, { UV_NO_PROGRESS: '1' }, {
    retryDelaysMs: [10, 20],
    runCommand: async (command, args, options) => {
      attempts.push({ command, args, options });
      if (attempts.length < 3) throw new Error('uv failed with exit 2');
    },
    sleep: async (delayMs) => { delays.push(delayMs); },
    warn: () => {},
  });

  assert.equal(attempts.length, 3);
  assert.deepEqual(delays, [10, 20]);
  assert.ok(attempts.every(({ command }) => command === 'uv'));
  assert.equal(attempts[0].args, uvArgs);
  assert.ok(!attempts[0].args.includes('--refresh'));
  assert.ok(attempts.slice(1).every(({ args }) => args.includes('--refresh')));
  assert.ok(attempts.every(({ args }) => args.includes('https://pypi-primary.example.test/simple/')));
  assert.ok(attempts.every(({ args }) => args.includes('https://pypi.example.test/simple')));
  assert.ok(attempts.every(({ options }) => options.env.UV_NO_PROGRESS === '1'));
});

test('runtime PyApp offline archive disables macOS AppleDouble metadata', () => {
  const env = offlineBundleSpawnEnv({ COPYFILE_DISABLE: '0' });
  assert.equal(env.COPYFILE_DISABLE, '1');
});

test('runtime PyApp offline install ignores the repo pyproject uv config', () => {
  const env = offlineBundleSpawnEnv({});
  assert.equal(env.UV_NO_CONFIG, '1');
});

test('runtime PyApp offline image uses target-native package and script paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-target-layout-'));
  try {
    const windows = offlineRuntimeImagePaths({
      platform: 'win32',
      pythonVersion: '3.12',
      distributionPathPrefix: 'python',
    }, root);
    assert.equal(windows.sitePackagesPath, join(root, 'python', 'Lib', 'site-packages'));
    mkdirSync(join(windows.sitePackagesPath, 'bin'), { recursive: true });
    writeFileSync(join(windows.sitePackagesPath, 'bin', 'helper.exe'), 'native-executable');
    writeFileSync(join(windows.sitePackagesPath, 'bin', 'helper'), '#!/build-host/python\nprint(1)\n');
    materializeOfflineRuntimeScripts({ platform: 'win32' }, windows);
    assert.equal(readFileSync(join(windows.prefixRoot, 'Scripts', 'helper.exe'), 'utf8'), 'native-executable');
    assert.equal(existsSync(join(windows.prefixRoot, 'Scripts', 'helper')), false);

    const posixRoot = join(root, 'posix');
    const posix = offlineRuntimeImagePaths({
      platform: 'linux',
      pythonVersion: '3.12',
      distributionPathPrefix: 'python',
    }, posixRoot);
    mkdirSync(join(posix.sitePackagesPath, 'bin'), { recursive: true });
    writeFileSync(join(posix.sitePackagesPath, 'bin', 'helper'), '#!/build-host/python\nprint(1)\n');
    materializeOfflineRuntimeScripts({ platform: 'linux' }, posix);
    assert.match(readFileSync(join(posix.prefixRoot, 'bin', 'helper'), 'utf8'), /^#!\/usr\/bin\/env python3\n/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function hostPython() {
  try {
    const version = execFileSync('python3', ['-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], {
      encoding: 'utf8',
    }).trim();
    return { command: 'python3', version };
  } catch {
    return null;
  }
}

test('runtime PyApp offline image ships unchecked-hash stdlib bytecode and checked-hash package bytecode, not tests', { skip: !hostPython() && 'needs python3' }, async () => {
  const python = hostPython();
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-bytecode-'));
  try {
    const paths = offlineRuntimeImagePaths({ platform: 'linux', pythonVersion: python.version }, root);
    const lib = dirname(paths.sitePackagesPath);
    mkdirSync(join(paths.sitePackagesPath, 'pkg', 'tests'), { recursive: true });
    writeFileSync(join(lib, 'stdlib_module.py'), 'VALUE = 1\n');
    writeFileSync(join(paths.sitePackagesPath, 'pkg', '__init__.py'), 'VALUE = 2\n');
    writeFileSync(join(paths.sitePackagesPath, 'pkg', 'tests', 'test_pkg.py'), 'VALUE = 3\n');
    const tag = `cpython-${python.version.replace('.', '')}`;
    // Timestamp bytecode already in the tree (the compiling interpreter writes
    // it for its own stdlib imports) must be replaced, not kept.
    execFileSync(python.command, ['-I', '-m', 'py_compile', join(lib, 'stdlib_module.py')]);
    assert.equal(readFileSync(join(lib, '__pycache__', `stdlib_module.${tag}.pyc`)).readUInt32LE(4), 0);

    await compileOfflineRuntimeBytecode(python.command, paths, {
      workDir: root,
      // Must not move the output out of the image.
      env: { ...process.env, PYTHONPYCACHEPREFIX: join(root, 'elsewhere') },
    });

    // PEP 552 flags: bit 0 hash-based, bit 1 check_source. The stdlib never
    // changes; site-packages does (self pip), so its bytecode checks its source.
    for (const [pyc, flags] of [
      [join(lib, '__pycache__', `stdlib_module.${tag}.pyc`), 0b01],
      [join(paths.sitePackagesPath, 'pkg', '__pycache__', `__init__.${tag}.pyc`), 0b11],
    ]) {
      const bytes = readFileSync(pyc);
      assert.equal(bytes.readUInt32LE(4), flags, `${pyc} has flags ${flags}`);
      assert.equal(bytes.includes(Buffer.from(root)), false, `${pyc} embeds no build path`);
    }
    // An upgrade after the build must not keep running the shipped bytecode.
    writeFileSync(join(paths.sitePackagesPath, 'pkg', '__init__.py'), 'VALUE = 22\n');
    const upgraded = execFileSync(python.command, ['-I', '-B', '-c', [
      'import sys',
      `sys.path.insert(0, ${JSON.stringify(paths.sitePackagesPath)})`,
      'import pkg',
      'print(pkg.VALUE)',
    ].join('\n')], { encoding: 'utf8' });
    assert.equal(upgraded.trim(), '22');
    assert.equal(existsSync(join(paths.sitePackagesPath, 'pkg', 'tests', '__pycache__')), false);
    assert.equal(existsSync(join(root, 'elsewhere')), false);

    await assert.rejects(
      compileOfflineRuntimeBytecode(python.command, { ...paths, pythonVersion: '2.7' }, { workDir: root, env: process.env }),
      /failed with exit 1/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runtime PyApp keeps on disk every package the runtime locates by file path', () => {
  const runtimeSource = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'apps', 'runtime', 'local_runtime');
  const located = new Set();
  for (const entry of readdirSync(runtimeSource, { recursive: true })) {
    if (!String(entry).endsWith('.py')) continue;
    const text = readFileSync(join(runtimeSource, String(entry)), 'utf8');
    // dist.locate_file("pkg/mod.py") hands back a path the code then opens or loads;
    // inside the Windows package archive there is no such file.
    for (const match of text.matchAll(/locate_file\(\s*["']([A-Za-z0-9_]+)\//g)) located.add(match[1]);
  }
  assert.ok(located.has('safecmd'), 'the scan still finds the safecmd lookup it exists to guard');
  for (const name of located) {
    assert.ok(OFFLINE_RUNTIME_UNARCHIVED_PACKAGES.includes(name), `${name} is located by file path, so it must stay on disk`);
  }
});

test('runtime PyApp archive self-check fails the build when an archived package cannot be imported from the archive', { skip: !hostPython() && 'needs python3' }, async () => {
  const python = hostPython();
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-selfcheck-'));
  try {
    const paths = offlineRuntimeImagePaths({ platform: 'win32', pythonVersion: python.version }, root);
    const sp = paths.sitePackagesPath;
    // Finds its own directory in a way the static rule cannot see, then lists it:
    // fine from files, a failure (the directory is a zip file) from the archive.
    mkdirSync(join(sp, 'sneaky'), { recursive: true });
    writeFileSync(join(sp, 'sneaky', '__init__.py'), [
      'import os, sys',
      'here = getattr(sys.modules[__name__], "__f" + "ile__")',
      'NAMES = os.listdir(os.path.dirname(here))',
      '',
    ].join('\n'));
    mkdirSync(join(sp, 'sneaky-1.0.dist-info'));
    writeFileSync(join(sp, 'sneaky-1.0.dist-info', 'RECORD'), 'sneaky/__init__.py,,\n');
    await compileOfflineRuntimeBytecode(python.command, paths, { workDir: root, env: process.env });
    await assert.rejects(
      archiveOfflineRuntimePackages(python.command, paths, { workDir: root, env: process.env }),
      /failed with exit 1/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const SELF_CHECK_FAILURES = {
  // Listed by walk_packages, but importing it fails only inside the archive.
  'a leaf subpackage': {
    'pkg/__init__.py': '',
    'pkg/deep/__init__.py': 'import pathlib\nNAMES = list(pathlib.Path(__spec__.origin).parent.iterdir())\n',
  },
  // A directory without __init__.py: walk_packages never lists what is below it.
  'a module under a namespace directory': {
    'pkg/__init__.py': '',
    'pkg/ns/leaf.py': 'import pathlib\nNAMES = list(pathlib.Path(__spec__.origin).parent.iterdir())\n',
  },
  // Only the first import fails; a retry would find the flag set and pass.
  'a module whose first import is the only failing one': {
    'pkg/__init__.py': '',
    'pkg/once.py': [
      'import builtins, pathlib',
      'seen = hasattr(builtins, "_cairnly_seen")',
      'builtins._cairnly_seen = True',
      'if not seen:',
      '    list(pathlib.Path(__spec__.origin).parent.iterdir())',
      '',
    ].join('\n'),
  },
  // The failure happens while another (optional-dependency) module imports it first;
  // importing the failed module again afterwards would succeed.
  'a module that fails while another module imports it first': {
    'pkg/__init__.py': '',
    'pkg/a.py': 'import pkg.b\nimport cairnly_missing_optional_dependency\n',
    'pkg/b.py': [
      'import builtins, pathlib',
      'seen = hasattr(builtins, "_cairnly_seen_b")',
      'builtins._cairnly_seen_b = True',
      'if not seen:',
      '    list(pathlib.Path(__spec__.origin).parent.iterdir())',
      '',
    ].join('\n'),
  },
  // A probe that dies must not make the package look unjudgeable.
  'a package that kills the interpreter on import': {
    'pkg/__init__.py': 'import os\nos._exit(3)\n',
  },
};

for (const [label, files] of Object.entries(SELF_CHECK_FAILURES)) {
  test(`runtime PyApp archive self-check fails the build for ${label}`, { skip: !hostPython() && 'needs python3' }, async () => {
    const python = hostPython();
    const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-selfcheck-case-'));
    try {
      const paths = offlineRuntimeImagePaths({ platform: 'win32', pythonVersion: python.version }, root);
      const sp = paths.sitePackagesPath;
      for (const [path, contents] of Object.entries(files)) {
        mkdirSync(dirname(join(sp, path)), { recursive: true });
        writeFileSync(join(sp, path), contents);
      }
      mkdirSync(join(sp, 'pkg-1.0.dist-info'));
      writeFileSync(join(sp, 'pkg-1.0.dist-info', 'RECORD'), Object.keys(files).map((path) => `${path},,\n`).join(''));
      await compileOfflineRuntimeBytecode(python.command, paths, { workDir: root, env: process.env });
      await assert.rejects(
        archiveOfflineRuntimePackages(python.command, paths, { workDir: root, env: process.env }),
        /failed with exit 1/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('runtime PyApp archive self-check restores the tree and removes the archive when it fails', { skip: !hostPython() && 'needs python3' }, async () => {
  const python = hostPython();
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-selfcheck-restore-'));
  try {
    const paths = offlineRuntimeImagePaths({ platform: 'win32', pythonVersion: python.version }, root);
    const sp = paths.sitePackagesPath;
    mkdirSync(join(sp, 'pkg'), { recursive: true });
    writeFileSync(join(sp, 'pkg', '__init__.py'), 'import pathlib\nNAMES = list(pathlib.Path(__spec__.origin).parent.iterdir())\n');
    mkdirSync(join(sp, 'okmod-1.0.dist-info'));
    writeFileSync(join(sp, 'okmod.py'), 'VALUE = 1\n');
    writeFileSync(join(sp, 'okmod-1.0.dist-info', 'RECORD'), 'okmod.py,,\n');
    mkdirSync(join(sp, 'pkg-1.0.dist-info'));
    writeFileSync(join(sp, 'pkg-1.0.dist-info', 'RECORD'), 'pkg/__init__.py,,\n');
    await compileOfflineRuntimeBytecode(python.command, paths, { workDir: root, env: process.env });
    await assert.rejects(
      archiveOfflineRuntimePackages(python.command, paths, { workDir: root, env: process.env }),
      /failed with exit 1/,
    );
    // Nothing is left half-moved: both packages are back, no staging dir, no archive.
    assert.equal(existsSync(join(sp, 'pkg', '__init__.py')), true);
    assert.equal(existsSync(join(sp, 'okmod.py')), true);
    assert.equal(existsSync(join(sp, '.archived-packages')), false);
    assert.equal(existsSync(join(sp, 'cairnly-packages.zip')), false);
    assert.equal(existsSync(join(sp, 'cairnly-packages.pth')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runtime PyApp archive self-check judges packages that import native Windows extension modules on a non-Windows host', { skip: (process.platform === 'win32' || !hostPython()) && 'needs a non-Windows host with python3' }, async () => {
  const python = hostPython();
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-selfcheck-native-'));
  try {
    const paths = offlineRuntimeImagePaths({ platform: 'win32', pythonVersion: python.version }, root);
    const sp = paths.sitePackagesPath;
    // extpkg ships a Windows extension module that cannot load here. natpkg imports it, and
    // would be skipped as "could not be judged" without a stand-in; it also breaks only
    // inside the archive, so a judged natpkg fails the build.
    mkdirSync(join(sp, 'extpkg'), { recursive: true });
    writeFileSync(join(sp, 'extpkg', '__init__.py'), '');
    writeFileSync(join(sp, 'extpkg', '_native.cp312-win_amd64.pyd'), 'MZ');
    mkdirSync(join(sp, 'natpkg'), { recursive: true });
    writeFileSync(join(sp, 'natpkg', '__init__.py'), [
      'import pathlib',
      'from extpkg import _native',
      'Thing = _native.Thing',
      'NAMES = list(pathlib.Path(__spec__.origin).parent.iterdir())',
      '',
    ].join('\n'));
    for (const [name, record] of [['extpkg', 'extpkg/__init__.py,,\nextpkg/_native.cp312-win_amd64.pyd,,\n'], ['natpkg', 'natpkg/__init__.py,,\n']]) {
      mkdirSync(join(sp, `${name}-1.0.dist-info`));
      writeFileSync(join(sp, `${name}-1.0.dist-info`, 'RECORD'), record);
    }
    await compileOfflineRuntimeBytecode(python.command, paths, { workDir: root, env: process.env });
    await assert.rejects(
      archiveOfflineRuntimePackages(python.command, paths, { workDir: root, env: process.env }),
      /failed with exit 1/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runtime PyApp host Python fetch needs tar and a tar.gz archive, and says what to do otherwise', async () => {
  const paths = { pythonPath: '/image/bin/python3', pythonVersion: '3.12' };
  const base = { platformKey: 'win32-x64', env: {}, workDir: '/unused', artifactBaseUrl: 'https://mirror.invalid/prereqs' };
  const deps = {
    hostPlatformKey: 'linux-x64',
    spawnSync: () => ({ status: 2, stdout: '' }),
    readPrereqSpec: () => ({ version: '3.12.14', tag: '20260825', platforms: ['linux-x64', 'win32-x64'] }),
  };
  await assert.rejects(
    resolveOfflineRuntimeBytecodePython(base, paths, { ...deps, commandExists: () => false }),
    /uv python install 3\.12.*needs tar and a tar\.gz Python archive/s,
  );
  await assert.rejects(
    resolveOfflineRuntimeBytecodePython(base, paths, { ...deps, commandExists: () => true, resolveArchiveType: () => 'zip' }),
    /uv python install 3\.12.*needs tar and a tar\.gz Python archive/s,
  );
});

test('runtime PyApp host Python lookup returns null, not a throw, for a lock entry without a tag', async () => {
  const paths = { pythonPath: '/image/bin/python3', pythonVersion: '3.12' };
  await assert.rejects(
    resolveOfflineRuntimeBytecodePython(
      { platformKey: 'win32-x64', env: {}, workDir: '/unused', artifactBaseUrl: 'https://mirror.invalid' },
      paths,
      {
        hostPlatformKey: 'linux-x64',
        spawnSync: () => ({ status: 2, stdout: '' }),
        readPrereqSpec: () => ({ version: '3.12.14', platforms: ['linux-x64', 'win32-x64'] }),
      },
    ),
    /uv python install 3\.12/,
  );
});

test('runtime PyApp image metadata records bytecode everywhere and the package archive only on Windows', () => {
  const paths = { pythonVersion: '3.12' };
  const facts = { constraintsSha256: 'a', projectWheelSha256: 'b', sourceDistributionSha256: 'c' };
  for (const [platform, platformKey, archived] of [
    ['darwin', 'darwin-arm64', false],
    ['linux', 'linux-x64', false],
    ['win32', 'win32-x64', true],
  ]) {
    const options = { platform, platformKey, runtimeVersion: '1.2.3b4' };
    assert.equal(shouldArchiveOfflineRuntimePackages(options), archived, platformKey);
    const metadata = offlineRuntimeImageMetadata(options, paths, { ...facts, packageArchive: shouldArchiveOfflineRuntimePackages(options) });
    assert.equal(metadata.bytecode, 'stdlib-unchecked-hash+site-packages-checked-hash', `${platformKey} still ships bytecode`);
    assert.equal(metadata.packageArchive, archived ? 'cairnly-packages.zip' : null, platformKey);
    assert.equal(metadata.pythonVersion, '3.12');
    assert.equal(metadata.platformKey, platformKey);
  }
});

test('runtime PyApp compiles bytecode for the image\'s pinned Python, not the build host\'s', async () => {
  const calls = [];
  await compileOfflineRuntimeBytecode(
    '/host/python3.9',
    { sitePackagesPath: '/image/Lib/site-packages', pythonVersion: '3.12' },
    { workDir: mkdtempSync(join(tmpdir(), 'cairnly-bytecode-pinned-')), env: {} },
    { runCommand: async (command, args) => { calls.push([command, ...args]); } },
  );
  assert.equal(calls.length, 1);
  // The script compares the interpreter it runs under with this version and
  // refuses to compile when they differ.
  assert.deepEqual(calls[0].slice(0, 3), ['/host/python3.9', '-I', '-B']);
  assert.equal(calls[0].at(-2), '/image/Lib');
  assert.equal(calls[0].at(-1), '3.12');
});

test('runtime PyApp Windows image drops Tk and its demos but keeps pip, include and libs', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-trim-'));
  try {
    const keep = ['python.exe', 'DLLs/_ssl.pyd', 'Lib/json/__init__.py', 'Lib/site-packages/pip/__init__.py', 'include/Python.h', 'libs/python312.lib'];
    const drop = ['tcl/tcl8.6/init.tcl', 'Lib/tkinter/__init__.py', 'Lib/idlelib/idle.py', 'Lib/turtledemo/clock.py', 'DLLs/_tkinter.pyd', 'DLLs/tcl86t.dll', 'DLLs/tk86t.dll'];
    for (const path of [...keep, ...drop]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), '');
    }
    assert.deepEqual(trimOfflineRuntimeImage({ platform: 'darwin' }, { prefixRoot: root }), []);
    assert.equal(existsSync(join(root, 'tcl')), true, 'other platforms are untouched');
    const removed = trimOfflineRuntimeImage({ platform: 'win32' }, { prefixRoot: root });
    assert.equal(removed.length, 7);
    for (const path of drop) assert.equal(existsSync(join(root, path)), false, `${path} dropped`);
    for (const path of keep) assert.equal(existsSync(join(root, path)), true, `${path} kept`);
    assert.deepEqual(trimOfflineRuntimeImage({ platform: 'win32' }, { prefixRoot: root }), [], 'idempotent');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runtime PyApp offline image compiles bytecode with a same-version host Python when cross-building', async () => {
  const paths = { pythonPath: '/image/bin/python3', pythonVersion: '3.12' };
  const calls = [];
  const found = (stdout, status = 0) => (command, args) => {
    calls.push([command, ...args]);
    return { status, stdout };
  };

  assert.equal(
    await resolveOfflineRuntimeBytecodePython({ platformKey: 'darwin-arm64' }, paths, {
      hostPlatformKey: 'darwin-arm64',
      spawnSync: found(''),
    }),
    '/image/bin/python3',
  );
  assert.deepEqual(calls, []);

  assert.equal(
    await resolveOfflineRuntimeBytecodePython({ platformKey: 'win32-x64', env: {} }, paths, {
      hostPlatformKey: 'darwin-arm64',
      spawnSync: found('/host/python3.12\n'),
    }),
    '/host/python3.12',
  );
  assert.deepEqual(calls, [['uv', 'python', 'find', '--no-project', '3.12']]);

  // CI hosts have no Python 3.12 of their own: fetch this host's mirrored one.
  const workDir = mkdtempSync(join(tmpdir(), 'cairnly-bytecode-host-'));
  const fetched = [];
  const spec = { version: '3.12.14', tag: '20260825', platforms: ['linux-x64', 'win32-x64'] };
  try {
    const python = await resolveOfflineRuntimeBytecodePython(
      { platformKey: 'win32-x64', env: {}, workDir, artifactBaseUrl: 'https://mirror.invalid/prereqs' },
      paths,
      {
        hostPlatformKey: 'linux-x64',
        spawnSync: found('', 2),
        readPrereqSpec: () => spec,
        downloadArchive: async (url, dir) => { fetched.push(url); return join(dir, 'python.tar.gz'); },
        runCommand: async (command, args) => { fetched.push([command, ...args].join(' ')); },
        existsSync: () => true,
      },
    );
    assert.equal(python, join(workDir, 'bytecode-host-python', 'python', 'bin', 'python3'));
    assert.match(fetched[0], /^https:\/\/mirror\.invalid\/prereqs\/.*3\.12\.14.*linux/);
    assert.match(fetched[1], /^tar -xzf /);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  // A mirrored Python of another minor version cannot compile this image.
  await assert.rejects(
    resolveOfflineRuntimeBytecodePython(
      { platformKey: 'linux-arm64', env: {}, workDir: '/unused', artifactBaseUrl: 'https://mirror.invalid' },
      paths,
      { hostPlatformKey: 'linux-x64', spawnSync: found('', 2), readPrereqSpec: () => ({ ...spec, version: '3.13.5' }) },
    ),
    /uv python install 3\.12/,
  );
  await assert.rejects(
    resolveOfflineRuntimeBytecodePython({ platformKey: 'linux-x64', env: {} }, paths, {
      hostPlatformKey: 'darwin-arm64',
      spawnSync: found('', 2),
    }),
    /uv python install 3\.12/,
  );
});

test('runtime PyApp offline requirements contain only the minimal baseline', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-offline-requirements-'));
  try {
    const requirements = readFileSync(copyConstraintsToRequirements({
      workDir,
      offlineBundle: true,
    }), 'utf8');
    assert.match(requirements, /^pydantic-ai-slim==/m);
    // The shell-command parser ships in the image: every host, SSH remotes
    // included, must be able to check shell commands without an online install.
    assert.match(requirements, /^safecmd==/m);
    assert.match(requirements, /^shfmt-py(?:==|\s*@)/m);
    // So does ripgrep, or the console grep tool walks the tree in Python.
    assert.match(requirements, /^cairnly-ripgrep\s*@/m);
    assert.doesNotMatch(requirements, /^markitdown==/m);
    assert.doesNotMatch(requirements, /^oss2==/m);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('local runtime wheel build stages into the PyApp artifact directory', () => {
  const packageJson = readJson(join(root, 'package.json'));
  assert.equal(
    packageJson.scripts?.['build:runtime'],
    'cd apps/runtime && uv build --wheel --out-dir ../../artifacts',
  );
});

test('runtime PyApp args default to public PyPI with no fallback index', () => {
  const keys = [
    'CAIRNLY_PYPI_INDEX_URL', 'PYPI_INDEX_URL', 'CAIRNLY_PYPI_EXTRA_INDEX_URL',
    'PYPI_EXTRA_INDEX_URL', 'UV_EXTRA_INDEX_URL',
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    const args = parseRuntimePyappArgs([]);
    assert.equal(args.indexUrl, 'https://pypi.org/simple');
    assert.ok(!args.extraIndexUrl);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

function pyappDistributionEmbeddedWheelFixture() {
  return [
    'fn install_project() -> Result<()> {',
    '    if !app::embedded_project().is_empty() {',
    '        let dir = tempdir().with_context(|| "unable to create temporary directory")?;',
    '        let file_name = app::project_embed_file_name();',
    '        let temp_path = dir.path().join(&file_name);',
    '        let mut command = pip_install_command();',
    '        command.arg(apply_project_features(',
    '            temp_path.to_string_lossy().as_ref().to_string(),',
    '        ));',
    '        pip_install(command, String::from("Installing"))',
    '    } else {',
    '        unreachable!()',
    '    }',
    '}',
    '',
  ].join('\n');
}

function pyappBuildRsProjectPathFixture(extra = '') {
  return [
    'fn set_project() {',
    '    let local_path = env::var("PYAPP_PROJECT_PATH").unwrap_or_default();',
    '    if !local_path.is_empty() {',
    '        set_project_dependency_file("");',
    '        set_runtime_variable("PYAPP__PROJECT_EMBED_FILE_NAME", "fixture.whl");',
    '        return;',
    '    }',
    '}',
    extra,
    '',
  ].join('\n');
}

test('runtime PyApp source patch constrains embedded wheel installs', () => {
  const sourceDir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-constraint-patch-'));
  try {
    mkdirSync(join(sourceDir, 'src'), { recursive: true });
    writeFileSync(join(sourceDir, 'Cargo.toml'), '[package]\nname = "pyapp"\nversion = "0.29.0"\nedition = "2021"\n');
    writeFileSync(join(sourceDir, 'build.rs'), pyappBuildRsProjectPathFixture());
    writeFileSync(join(sourceDir, 'src', 'distribution.rs'), pyappDistributionEmbeddedWheelFixture());

    patchPyappSource(sourceDir);
    const buildRs = readFileSync(join(sourceDir, 'build.rs'), 'utf8');
    const once = readFileSync(join(sourceDir, 'src', 'distribution.rs'), 'utf8');
    assert.match(buildRs, /CAIRNLY_PROJECT_PATH_DEPENDENCY_FILE_PATCH/);
    assert.match(buildRs, /env::var\("PYAPP_PROJECT_DEPENDENCY_FILE"\)/);
    assert.match(once, /CAIRNLY_EMBEDDED_WHEEL_CONSTRAINT_PATCH/);
    assert.match(once, /let dependency_file = app::project_dependency_file\(\);/);
    assert.match(once, /command\.args\(\["--constraint", dependency_path\.to_string_lossy\(\)\.as_ref\(\)\]\);/);

    patchPyappSource(sourceDir);
    const twice = readFileSync(join(sourceDir, 'src', 'distribution.rs'), 'utf8');
    assert.equal(twice, once, 'PyApp source patch must be idempotent');
  } finally {
    rmSync(sourceDir, { recursive: true, force: true });
  }
});

const rawPyappSmokeBinary = process.env.CAIRNLY_RUNTIME_PYAPP_RAW_SMOKE_BINARY || '';
test('runtime PyApp raw binary cold-starts from its embedded offline image', {
  skip: rawPyappSmokeBinary ? false : 'set CAIRNLY_RUNTIME_PYAPP_RAW_SMOKE_BINARY=/path/to/cairnly-local-runtime to run the cold raw-binary smoke test',
  timeout: 240_000,
}, async () => {
  const binary = resolve(rawPyappSmokeBinary);
  assert.equal(existsSync(binary), true, `raw smoke binary does not exist: ${binary}`);

  const runtimeVersion = releaseVersionFromPep440(pyprojectVersion(join(root, 'apps', 'runtime', 'pyproject.toml')));
  const platformKey = `${process.platform}-${process.arch}`;
  const tempRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-raw-smoke-'));
  const copiedBinary = join(tempRoot, 'bin', process.platform === 'win32' ? 'cairnly-local-runtime.exe' : 'cairnly-local-runtime');
  const cairnlyHome = join(tempRoot, 'cairnly-home');
  const runtimeHome = join(cairnlyHome, 'runtime');
  const instanceDir = join(runtimeHome, 'instances', 'raw-smoke');
  const logDir = join(cairnlyHome, 'logs', 'runtime', 'raw-smoke');
  const installDir = join(runtimeHome, 'versions', runtimeVersion, 'pyapp', platformKey, 'pyapp');
  const uvCacheDir = join(runtimeHome, 'cache', 'uv');
  const lockPath = join(instanceDir, 'runtime.lock');
  const constraintsPath = join(root, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap', 'runtime-constraints-minimal.txt');
  const constraints = requirementLinesWithoutComments(readFileSync(constraintsPath, 'utf8'));
  const expectedVersions = Object.fromEntries(
    ['pydantic-ai-slim', 'fastapi', 'pydantic', 'fastmcp', 'mcp']
      .map((name) => [name, requirementVersion(constraints, name)])
      .filter(([, version]) => version),
  );

  mkdirSync(dirname(copiedBinary), { recursive: true });
  mkdirSync(instanceDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  mkdirSync(uvCacheDir, { recursive: true });
  copyFileSync(binary, copiedBinary);
  if (process.platform !== 'win32') chmodSync(copiedBinary, 0o755);

  const env = {
    ...process.env,
    HOME: join(tempRoot, 'home'),
    XDG_CACHE_HOME: join(tempRoot, 'cache'),
    CAIRNLY_HOME: cairnlyHome,
    CAIRNLY_DATA_DIR: cairnlyHome,
    CAIRNLY_RUNTIME_HOME: runtimeHome,
    CAIRNLY_LOG_DIR: join(cairnlyHome, 'logs'),
    CAIRNLY_RUNTIME_INSTANCE_DIR: instanceDir,
    CAIRNLY_RUNTIME_LOG_DIR: logDir,
    CAIRNLY_RUNTIME_LOG_ID: 'raw-smoke',
    CAIRNLY_RUNTIME_VERSION: runtimeVersion,
    CAIRNLY_RUNTIME_INSTANCE: 'desktop',
    CAIRNLY_RUNTIME_CLIENT_ID: 'desktop',
    CAIRNLY_RUNTIME_CLIENT_UID: 'raw-smoke-client',
    CAIRNLY_RUNTIME_CLIENT_UID_HASH: 'rawsmokeclient',
    CAIRNLY_RUNTIME_INSTANCE_ID: 'raw-smoke',
    CAIRNLY_RUNTIME_PLATFORM_KEY: platformKey,
    CAIRNLY_RUNTIME_REGISTRY_RECORD: join(runtimeHome, 'registry', 'instances', 'raw-smoke.json'),
    'PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME': installDir,
    UV_CACHE_DIR: uvCacheDir,
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    ALL_PROXY: 'http://127.0.0.1:9',
    http_proxy: 'http://127.0.0.1:9',
    https_proxy: 'http://127.0.0.1:9',
    all_proxy: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  };
  delete env.PIP_CONSTRAINT;
  delete env.UV_CONSTRAINT;
  mkdirSync(env.HOME, { recursive: true });

  let stdout = '';
  let stderr = '';
  let runtimeUrl = null;
  const child = spawn(copiedBinary, ['serve', '--print-port-and-detach'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString();
    stdout += text;
    for (const line of text.split(/\r?\n/).filter(Boolean)) {
      const parsed = (() => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })();
      if (parsed && typeof parsed.port === 'number') runtimeUrl = `http://127.0.0.1:${parsed.port}`;
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const childExit = new Promise((resolvePromise) => {
    child.on('exit', (code, signal) => resolvePromise({ code, signal }));
  });

  try {
    const startedAt = Date.now();
    while (!runtimeUrl && Date.now() - startedAt < 120_000) {
      await sleep(250);
    }
    const exit = await Promise.race([
      childExit,
      sleep(1_000).then(() => null),
    ]);
    if (!runtimeUrl && exit) {
      assert.fail(`raw runtime launcher exited before printing a port: ${JSON.stringify(exit)}\nstdout=${stdout}\nstderr=${stderr}`);
    }
    assert.ok(runtimeUrl, `raw runtime launcher did not print a port\nstdout=${stdout}\nstderr=${stderr}`);

    let ready = false;
    while (!ready && Date.now() - startedAt < 180_000) {
      try {
        const response = await fetch(`${runtimeUrl}/ready`, { signal: AbortSignal.timeout(1_000) });
        ready = response.ok;
      } catch {
        ready = false;
      }
      if (!ready) await sleep(500);
    }
    if (!ready) {
      const runtimeLogPath = join(logDir, 'runtime.log');
      const runtimeLog = existsSync(runtimeLogPath) ? readFileSync(runtimeLogPath, 'utf8') : '<missing runtime.log>';
      assert.fail(`raw runtime did not become ready at ${runtimeUrl}\nstdout=${stdout}\nstderr=${stderr}\nruntime.log=${runtimeLog}`);
    }

    const python = process.platform === 'win32'
      ? join(installDir, 'python.exe')
      : join(installDir, 'bin', 'python3');
    const runtimeCommandDir = process.platform === 'win32'
      ? join(installDir, 'Scripts')
      : join(installDir, 'bin');
    const installedRuntimeEnv = {
      ...env,
      PATH: `${runtimeCommandDir}${delimiter}${env.PATH || ''}`,
    };
    const versions = JSON.parse(execFileSync(python, [
      '-c',
      [
        'import importlib.metadata as m, json, sys',
        'names = sys.argv[1:]',
        'versions = {d.metadata["Name"].lower(): d.version for d in m.distributions()}',
        'print(json.dumps({name: versions.get(name.lower()) for name in names}, sort_keys=True))',
      ].join('; '),
      ...Object.keys(expectedVersions),
    ], { encoding: 'utf8', env: installedRuntimeEnv }));
    assert.deepEqual(versions, expectedVersions);
    const safeShell = JSON.parse(execFileSync(python, [
      '-c',
      [
        'import json',
        'from local_runtime.harness.execute_policy import validate_read_only_command',
        'result = validate_read_only_command("git status")',
        'print(json.dumps({"allowed": result.allowed, "reason": result.reason}))',
      ].join('; '),
    ], { encoding: 'utf8', env: installedRuntimeEnv }));
    assert.equal(safeShell.allowed, false);
    assert.equal(typeof safeShell.reason, 'string');
    assert.ok(safeShell.reason.length > 0);
    assert.equal(existsSync(lockPath), true, `runtime lock should exist at ${lockPath}`);
    assert.deepEqual(readdirSync(uvCacheDir), [], 'offline launcher must not materialize a uv cache');
  } finally {
    try {
      execFileSync(copiedBinary, ['stop'], { env, timeout: 30_000, stdio: 'ignore' });
    } catch {
      // The smoke failure already carries stdout/stderr/runtime.log context.
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('runtime PyApp prefetches embedded remote Python before invoking cargo', async () => {
  const previousFetch = globalThis.fetch;
  const workDir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-prefetch-'));
  const remote = 'https://artifacts.example.test/binaries/python/3.12.14/cpython-3.12.14+20260825-aarch64-apple-darwin-install_only_stripped.tar.gz';
  let calls = 0;
  try {
    globalThis.fetch = async (url, init = {}) => {
      calls += 1;
      assert.equal(String(url), remote);
      assert.ok(init.signal, 'prefetch must bound the download with an AbortSignal');
      return new Response(Buffer.from('python-archive'), { status: 200 });
    };

    const options = await prefetchRemoteDistributionForBuild({
      env: {},
      workDir,
      platform: 'darwin',
      inputBinary: null,
      dryRun: false,
      distributionEmbed: true,
      distributionSource: remote,
      distributionPath: '',
      distributionPathPrefix: 'python',
    });

    assert.equal(calls, 1);
    assert.equal(options.prefetchedDistributionFromSource, true);
    assert.equal(options.distributionSource, remote);
    assert.equal(options.distributionPythonPath, 'bin/python3');
    assert.equal(readFileSync(options.pyappDistributionPath, 'utf8'), 'python-archive');

    const env = buildPyAppEnv(
      {
        ...options,
        runtimeVersion: '1.2.3b4',
        indexUrl: 'https://pypi.example.test/simple',
        extraIndexUrl: 'null',
        pythonVersion: '3.12',
        uvEnabled: false,
      },
      join(workDir, 'runtime-requirements.txt'),
    );

    assert.equal(env.PYAPP_DISTRIBUTION_PATH, options.pyappDistributionPath);
    assert.equal(env.PYAPP_DISTRIBUTION_SOURCE, undefined);
    assert.equal(env.PYAPP_DISTRIBUTION_PYTHON_PATH, 'bin/python3');
    assert.equal(env.PYAPP_DISTRIBUTION_PATH_PREFIX, 'python');
  } finally {
    globalThis.fetch = previousFetch;
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('runtime PyApp linux launchers use zigbuild with a portable glibc floor', () => {
  assert.equal(cargoTargetForPlatformKey('linux-x64'), 'x86_64-unknown-linux-gnu.2.17');
  assert.equal(cargoTargetForPlatformKey('linux-arm64'), 'aarch64-unknown-linux-gnu.2.17');
  assert.equal(shouldResolveRustTargetForBuild('linux-x64', 'linux-x64', false), true);
  assert.equal(shouldResolveRustTargetForBuild('linux-arm64', 'linux-arm64', false), true);
  assert.equal(needsZig('x86_64-unknown-linux-gnu.2.17', 'linux'), true);
  assert.equal(needsZig('aarch64-unknown-linux-gnu.2.17', 'linux'), true);
  assert.equal(resolveCargoSubcommand({ target: 'x86_64-unknown-linux-gnu.2.17' }), 'zigbuild');
  assert.equal(resolveCargoSubcommand({ target: 'aarch64-unknown-linux-gnu.2.17' }), 'zigbuild');
});

test('runtime PyApp build prepares source from archive with embedded wheel constraint patch', async () => {
  const sourceParent = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-source-archive-input-'));
  const outputRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-source-archive-output-'));
  const preparedSourceDir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-pyapp-source-archive-prepared-'));
  const archivePath = join(sourceParent, 'pyapp-0.29.0.crate');
  try {
    rmSync(preparedSourceDir, { recursive: true, force: true });
    const sourceDir = join(sourceParent, 'pyapp-0.29.0');
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(join(sourceDir, 'src'), { recursive: true });
    writeFileSync(join(sourceDir, 'Cargo.toml'), '[package]\nname = "pyapp"\nversion = "0.29.0"\nedition = "2021"\n');
    writeFileSync(join(sourceDir, 'build.rs'), pyappBuildRsProjectPathFixture([
      'fn set_uv_source() {',
      '    let source = String::from("https://artifacts.example.test/ai-tools/binaries/uv/0.11.11/linux-arm64.tar.gz");',
      '    set_runtime_variable("PYAPP__UV_ARTIFACT_NAME", filename_from_url(&source));',
      '}',
      '',
    ].join('\n')));
    writeFileSync(join(sourceDir, 'src', 'distribution.rs'), pyappDistributionEmbeddedWheelFixture());
    execFileSync('tar', ['-czf', archivePath, '-C', sourceParent, 'pyapp-0.29.0']);

    await stageRuntimePyapp({
      defaultPyappSourceDir: preparedSourceDir,
      pyappSourceArchive: archivePath,
      outputDir: outputRoot,
      platform: 'linux',
      arch: 'arm64',
      runtimeVersion: '1.2.3b4',
      packageVersion: '1.2.3-beta.4',
      artifactBaseUrl: 'https://artifacts.example.test/ai-tools',
      indexUrl: 'https://pypi.example.test/simple',
      extraIndexUrl: 'null',
      dryRun: true,
      skipPackageCopy: true,
      env: {
        VERSION: '1.2.3-beta.4',
      },
    });

    const buildRs = readFileSync(join(preparedSourceDir, 'build.rs'), 'utf8');
    const distributionRs = readFileSync(join(preparedSourceDir, 'src', 'distribution.rs'), 'utf8');
    assert.equal(existsSync(join(preparedSourceDir, 'Cargo.toml')), true);
    assert.match(distributionRs, /CAIRNLY_EMBEDDED_WHEEL_CONSTRAINT_PATCH/);
    assert.match(distributionRs, /command\.args\(\["--constraint", dependency_path\.to_string_lossy\(\)\.as_ref\(\)\]\);/);
    assert.match(buildRs, /CAIRNLY_PROJECT_PATH_DEPENDENCY_FILE_PATCH/);
    // Source is prepared for the build, but PyApp's build.rs keeps the stock uv
    // artifact name behavior.
    assert.match(buildRs, /set_runtime_variable\("PYAPP__UV_ARTIFACT_NAME", filename_from_url\(&source\)\);/);
    assert.doesNotMatch(buildRs, /env::var\("PYAPP__UV_ARTIFACT_NAME"\)/);
  } finally {
    rmSync(sourceParent, { recursive: true, force: true });
    rmSync(outputRoot, { recursive: true, force: true });
    rmSync(preparedSourceDir, { recursive: true, force: true });
  }
});

test('runtime PyApp build stages only the packages needed by the selected targets', () => {
  const relpaths = (only = null, except = null) => runtimeBinaryPackageDirs(only, except)
    .map((dir) => dir.replace(`${root}/`, ''));

  assert.deepEqual(
    relpaths(),
    ['packages/runtime-bindings'],
  );
  assert.deepEqual(
    relpaths('runtime-bindings'),
    ['packages/runtime-bindings'],
  );
  assert.deepEqual(
    relpaths('cli'),
    ['packages/runtime-bindings'],
  );
  assert.deepEqual(
    relpaths('vscode'),
    ['packages/runtime-bindings'],
  );
  assert.deepEqual(
    relpaths('desktop'),
    [],
  );
  assert.deepEqual(
    relpaths(null, 'cli'),
    ['packages/runtime-bindings'],
  );
  assert.deepEqual(
    relpaths(null, 'runtime-bindings'),
    [],
  );
  assert.throws(
    () => validateBuildSelection(null, 'runtime-bindings'),
    /requires runtime-bindings in the same release selection/,
  );
  assert.throws(
    () => validateBuildSelection('cli', 'runtime-bindings'),
    /requires runtime-bindings in the same release selection/,
  );
  assert.throws(
    () => validateBuildSelection(null, 'cli,runtime-bindings'),
    /requires runtime-bindings in the same release selection/,
  );
});

test('runtimeBinaryTargets defaults to the full matrix and honors the env override', () => {
  assert.deepEqual(runtimeBinaryTargets({}), [
    'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64',
  ]);
  assert.deepEqual(
    runtimeBinaryTargets({ CAIRNLY_RUNTIME_BINARY_PLATFORMS: 'linux-x64, linux-arm64' }),
    ['linux-x64', 'linux-arm64'],
  );
  assert.throws(
    () => runtimeBinaryTargets({ CAIRNLY_RUNTIME_BINARY_PLATFORMS: 'win32-arm64' }),
    /Unsupported runtime binary target/,
  );
});

test('verifyStagedRuntimeBinaries fails when a target launcher or manifest entry is missing', () => {
  const packageDir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bin-verify-'));
  const runtimeBinDir = join(packageDir, 'runtime-bin');
  try {
    mkdirSync(join(runtimeBinDir, 'linux-x64'), { recursive: true });
    writeFileSync(join(runtimeBinDir, 'linux-x64', 'cairnly-local-runtime'), 'bin');
    writeFileSync(join(runtimeBinDir, 'manifest.json'), JSON.stringify({
      platforms: {
        'linux-x64': { path: 'linux-x64/cairnly-local-runtime' },
        // linux-arm64 listed in the manifest but the launcher file is absent.
        'linux-arm64': { path: 'linux-arm64/cairnly-local-runtime' },
      },
    }));

    // Present + on disk → OK.
    verifyStagedRuntimeBinaries([packageDir], ['linux-x64']);
    // Listed but file missing → fail.
    assert.throws(
      () => verifyStagedRuntimeBinaries([packageDir], ['linux-x64', 'linux-arm64']),
      /missing linux-arm64/,
    );
    // Not in the manifest at all → fail.
    assert.throws(
      () => verifyStagedRuntimeBinaries([packageDir], ['linux-x64', 'win32-x64']),
      /missing win32-x64/,
    );
  } finally {
    rmSync(packageDir, { recursive: true, force: true });
  }
});

test('verifyStagedRuntimeBinaries fails when beta staging carries stable-named launchers', () => {
  const packageDir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bin-channel-verify-'));
  const runtimeBinDir = join(packageDir, 'runtime-bin');
  try {
    mkdirSync(join(runtimeBinDir, 'darwin-arm64'), { recursive: true });
    writeFileSync(join(runtimeBinDir, 'darwin-arm64', 'cairnly-local-runtime'), 'bin');
    writeFileSync(join(runtimeBinDir, 'manifest.json'), JSON.stringify({
      platforms: {
        'darwin-arm64': { path: 'darwin-arm64/cairnly-local-runtime' },
      },
    }));

    assert.throws(
      () => verifyStagedRuntimeBinaries([packageDir], ['darwin-arm64'], {
        expectedCommand: 'cairnly-local-runtime-beta',
      }),
      /wrong launcher command for darwin-arm64/,
    );
  } finally {
    rmSync(packageDir, { recursive: true, force: true });
  }
});

test('desktop runtime platform keys follow desktop platform arch settings', () => {
  assert.deepEqual(desktopRuntimePlatformKeys(['mac'], {}), ['darwin-arm64', 'darwin-x64']);
  assert.deepEqual(desktopRuntimePlatformKeys(['win'], {}), ['win32-x64']);
  assert.deepEqual(
    desktopRuntimePlatformKeys(['win', 'linux'], {
      CAIRNLY_WIN_ARCH: 'x64',
      CAIRNLY_LINUX_ARCH: 'x64, arm64',
    }),
    ['win32-x64', 'linux-x64', 'linux-arm64'],
  );
  assert.deepEqual(
    desktopBuildJobs(['mac'], { CAIRNLY_MAC_ARCH: 'arm64,x64' }).map((job) => ({
      desktopPlatform: job.desktopPlatform,
      platformKey: job.platformKey,
      arch: job.arch,
      archEnvName: job.archEnvName,
    })),
    [
      { desktopPlatform: 'mac', platformKey: 'darwin-arm64', arch: 'arm64', archEnvName: 'CAIRNLY_MAC_ARCH' },
      { desktopPlatform: 'mac', platformKey: 'darwin-x64', arch: 'x64', archEnvName: 'CAIRNLY_MAC_ARCH' },
    ],
  );
  assert.throws(
    () => desktopRuntimePlatformKeys(['win'], { CAIRNLY_WIN_ARCH: 'arm64' }),
    /Unsupported desktop runtime target/,
  );
});

test('first-party release versions and dependency edges stay aligned', () => {
  const version = readFileSync(join(root, 'VERSION'), 'utf8').trim();
  const pythonVersion = toPep440Version(version);
  assert.equal(readJson(join(root, 'packages', 'runtime-bindings', 'package.json')).version, version);
  assert.equal(readJson(join(root, 'apps', 'desktop', 'package.json')).version, version);
  assert.equal(readJson(join(root, 'apps', 'vscode-extension', 'package.json')).version, version);
  assert.equal(pyprojectVersion(join(root, 'apps', 'runtime', 'pyproject.toml')), pythonVersion);
  assert.equal(pyprojectVersion(join(root, 'packages', 'cairnly-sdk', 'pyproject.toml')), pythonVersion);
  assert.equal(pythonModuleVersion(join(root, 'packages', 'cairnly-sdk', 'cairnly_sdk', '__init__.py')), pythonVersion);

  const runtimePyproject = readFileSync(join(root, 'apps', 'runtime', 'pyproject.toml'), 'utf8');
  assert.doesNotMatch(pyprojectDependenciesBlock(runtimePyproject), /cairnly-sdk/);
  assert.match(runtimePyproject, new RegExp(`"cairnly-sdk\\[[^"]+\\]==${pythonVersion.replaceAll('.', '\\.')}"`));
  assertRuntimeVendorsSdk(runtimePyproject);
  const desktopPackage = readJson(join(root, 'apps', 'desktop', 'package.json'));
  // Workspace edges: pnpm links the local package and `pnpm pack` pins the version.
  assert.equal(desktopPackage.dependencies['cairnly-runtime-bindings'], 'workspace:*');
  assert.equal(readJson(join(root, 'apps', 'cli', 'package.json')).dependencies['cairnly-runtime-bindings'], 'workspace:*');
  assert.equal(readJson(join(root, 'apps', 'vscode-extension', 'package.json')).dependencies['cairnly-runtime-bindings'], 'workspace:*');
  assert.ok(readJson(join(root, 'packages', 'runtime-bindings', 'package.json')).files.includes('runtime-bin/manifest.json'));
  assert.equal(readJson(join(root, 'apps', 'cli', 'package.json')).files.includes('runtime-bin'), false);
  assert.equal(readJson(join(root, 'apps', 'vscode-extension', 'package.json')).files.includes('runtime-bin'), false);

});

test('runtime constraints exclude vendored sdk and local path entries', () => {
  const bootstrapDir = join(root, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap');
  const constraintsByName = Object.fromEntries([
    'runtime-constraints-minimal.txt',
    'runtime-constraints-lazy-document-tools.txt',
    'runtime-constraints.txt',
  ].map((fileName) => [
    fileName,
    requirementLinesWithoutComments(readFileSync(join(bootstrapDir, fileName), 'utf8')),
  ]));
  const requirements = constraintsByName['runtime-constraints.txt'];

  for (const [fileName, fileRequirements] of Object.entries(constraintsByName)) {
    assert.doesNotMatch(fileRequirements, /^cairnly-sdk==/m, `${fileName} must not include cairnly-sdk`);
    assert.doesNotMatch(fileRequirements, /^-e\s/m, `${fileName} must not include editable deps`);
    assert.doesNotMatch(fileRequirements, /^\.$/m, `${fileName} must not include project deps`);
    assert.doesNotMatch(fileRequirements, /\.\.\//, `${fileName} must not include local path deps`);
  }
  assert.doesNotMatch(constraintsByName['runtime-constraints-minimal.txt'], /^markdownify==|^markitdown==/m);
  assert.match(constraintsByName['runtime-constraints-minimal.txt'], /^safecmd==/m);
  assert.match(constraintsByName['runtime-constraints-minimal.txt'], /^shfmt-py\s@/m);
  assert.match(constraintsByName['runtime-constraints-minimal.txt'], /^cairnly-ripgrep\s@ https:\/\//m);
  // The Windows image is built on a Mac with `--python-platform
  // x86_64-pc-windows-msvc`, where uv reports platform_machine `x86_64`, not
  // the native `AMD64`. Without that arm the Windows image has no rg, and
  // takes shfmt-py from the registry instead of the private-index pin.
  for (const name of ['cairnly-ripgrep', 'shfmt-py']) {
    assert.match(
      constraintsByName['runtime-constraints-minimal.txt'],
      new RegExp(`^${name}\\s@ \\S+win_amd64\\.whl ; .*platform_machine == 'x86_64' and sys_platform == 'win32'`, 'm'),
      `${name} must pin its win_amd64 wheel for the cross-built Windows image`,
    );
  }
  assert.match(constraintsByName['runtime-constraints-lazy-document-tools.txt'], /^markdownify==/m);
  assert.match(constraintsByName['runtime-constraints-lazy-document-tools.txt'], /^markitdown==/m);
  assert.doesNotMatch(constraintsByName['runtime-constraints-lazy-document-tools.txt'], /^safecmd==|^shfmt-py(?:==|\s@)/m);
  assert.match(requirements, /^pydantic-ai-slim==/m);
  assert.match(requirements, /^fastmcp==/m);
  assert.match(requirements, /^python-socketio==/m);
  assert.match(requirements, /^markdownify==/m);
  assert.match(requirements, /^markitdown==/m);
  assert.match(requirements, /^safecmd==/m);
  assert.match(requirements, /^shfmt-py\s@/m);
  for (const packageName of [
    'prometheus-fastapi-instrumentator',
    'opentelemetry-sdk',
    'opentelemetry-exporter-otlp-proto-common',
    'opentelemetry-exporter-otlp-proto-http',
    'opentelemetry-instrumentation',
    'opentelemetry-instrumentation-aiohttp-client',
    'opentelemetry-instrumentation-asgi',
    'opentelemetry-instrumentation-fastapi',
    'opentelemetry-instrumentation-httpx',
    'opentelemetry-proto',
    'opentelemetry-semantic-conventions',
    'opentelemetry-util-http',
  ]) {
    assert.doesNotMatch(
      requirements,
      new RegExp(`^${packageName}==`, 'm'),
      `${packageName} should not be installed for local runtime observability`,
    );
  }
});

test('runtime constraints align FastMCP meta and slim distributions after the package split', () => {
  const bootstrapDir = join(root, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap');

  for (const fileName of [
    'runtime-constraints-minimal.txt',
    'runtime-constraints.txt',
  ]) {
    const constraints = requirementLinesWithoutComments(readFileSync(join(bootstrapDir, fileName), 'utf8'));
    assert.doesNotThrow(() => assertFastMcpPackageAlignment(constraints, fileName));
  }

  assert.match(
    readFileSync(join(root, 'apps', 'runtime', 'pyproject.toml'), 'utf8'),
    /"fastmcp>=4\.1\.0,<5\.0\.0"/,
  );
  assert.match(
    readFileSync(join(root, 'packages', 'cairnly-sdk', 'pyproject.toml'), 'utf8'),
    /"fastmcp>=3\.3\.0,<5\.0\.0"/,
  );
});

test('release build rejects unsafe FastMCP package combinations', () => {
  assert.throws(
    () => assertFastMcpPackageAlignment('fastmcp==3.2.0\nfastmcp-slim==3.4.0\n', 'fixture'),
    /pins pre-split fastmcp==3\.2\.0/,
  );
  assert.throws(
    () => assertFastMcpPackageAlignment('fastmcp==3.4.0\nfastmcp-slim==3.4.1\n', 'fixture'),
    /versions must match/,
  );
  assert.doesNotThrow(
    () => assertFastMcpPackageAlignment('fastmcp==3.4.0\nfastmcp-slim==3.4.0\n', 'fixture'),
  );
});

test('runtime bootstrap constraints only pin versions resolved by the runtime lock', () => {
  const bootstrapDir = join(root, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap');
  const lockVersions = lockedPackageVersions(readFileSync(join(root, 'apps', 'runtime', 'uv.lock'), 'utf8'));

  for (const fileName of [
    'runtime-constraints-minimal.txt',
    'runtime-constraints-lazy-document-tools.txt',
    'runtime-constraints.txt',
  ]) {
    const constraints = requirementLinesWithoutComments(readFileSync(join(bootstrapDir, fileName), 'utf8'));
    for (const match of constraints.matchAll(/^([a-z0-9_.-]+)==([^\s;]+)/gim)) {
      const [, packageName, pinnedVersion] = match;
      const normalizedName = packageName.toLowerCase().replace(/[-_.]+/g, '-');
      assert.ok(
        lockVersions.get(normalizedName)?.has(pinnedVersion),
        `${fileName} pins ${packageName}==${pinnedVersion}, which is absent from runtime/uv.lock`,
      );
    }
  }
});

test('runtime wheel embeds release config and variant, vendors cairnly_sdk, and omits external sdk/observability requirements', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-wheel-vendored-sdk-'));
  try {
    const wheelEnv = {
      ...process.env,
      RUNTIME_API_GATEWAY_URL: 'https://gateway.embedded.example',
      RUNTIME_REGISTRY_URL: 'https://registry.embedded.example',
      RUNTIME_SUPABASE_URL: 'https://supabase.embedded.example',
      RUNTIME_SUPABASE_ANON_KEY: 'embedded-supabase-anon-key',
      WEB_CLIENT_BFF_URL: 'https://bff.embedded.example',
      CAIRNLY_VARIANT_FILE: join(root, 'variant.prod.json'),
    };
    execFileSync('uv', ['build', '--wheel', '--out-dir', outDir], {
      cwd: join(root, 'apps', 'runtime'),
      env: wheelEnv,
      stdio: 'pipe',
    });
    const wheelName = readdirSync(outDir).find((name) => /^cairnly_local_runtime-.*\.whl$/.test(name));
    assert.ok(wheelName, `runtime wheel not found in ${outDir}`);
    const wheelPath = join(outDir, wheelName);
    const python = process.env.PYTHON || 'python3';
    execFileSync(python, [join(root, 'scripts', 'verify-runtime-wheel-config.py'), wheelPath], {
      env: wheelEnv,
      stdio: 'pipe',
    });
    const mismatch = captureThrown(() => execFileSync(
      python,
      [join(root, 'scripts', 'verify-runtime-wheel-config.py'), wheelPath],
      {
        env: { ...wheelEnv, RUNTIME_SUPABASE_ANON_KEY: 'different-anon-key' },
        stdio: 'pipe',
      },
    ));
    const mismatchOutput = `${String(mismatch.stdout || '')}${String(mismatch.stderr || '')}`;
    assert.match(mismatchOutput, /values do not match release environment for: supabase_anon_key/);
    assert.doesNotMatch(mismatchOutput, /embedded-supabase-anon-key|different-anon-key/);
    const variantMismatch = captureThrown(() => execFileSync(
      python,
      [join(root, 'scripts', 'verify-runtime-wheel-config.py'), wheelPath],
      {
        env: { ...wheelEnv, CAIRNLY_VARIANT_FILE: join(root, 'variant.beta.json') },
        stdio: 'pipe',
      },
    ));
    const variantMismatchOutput = `${String(variantMismatch.stdout || '')}${String(variantMismatch.stderr || '')}`;
    assert.match(variantMismatchOutput, /embedded runtime variant values do not match release environment/);
    const incompleteVariant = join(outDir, 'variant.incomplete.json');
    writeFileSync(incompleteVariant, JSON.stringify({ variant: 'prod' }));
    const incompleteVariantError = captureThrown(() => execFileSync(
      python,
      [join(root, 'scripts', 'verify-runtime-wheel-config.py'), wheelPath],
      {
        env: { ...wheelEnv, CAIRNLY_VARIANT_FILE: incompleteVariant },
        stdio: 'pipe',
      },
    ));
    assert.match(
      `${String(incompleteVariantError.stdout || '')}${String(incompleteVariantError.stderr || '')}`,
      /runtime variant manifest is missing required fields/,
    );
    execFileSync(python, [
      '-c',
      `
import hashlib, json, sys, zipfile
from pathlib import Path
wheel = sys.argv[1]
repo = Path(sys.argv[2])
data_root = repo / "data"
declared = json.loads((data_root / "runtime-bundle.json").read_text())
with zipfile.ZipFile(wheel) as z:
    names = z.namelist()
    assert any(name.startswith("cairnly_sdk/") for name in names), "cairnly_sdk package is missing"
    for name, source in {
        "cairnly_sdk/client/socketio.py": repo / "packages/cairnly-sdk/cairnly_sdk/client/socketio.py",
        "local_runtime/main.py": repo / "apps/runtime/local_runtime/main.py",
    }.items():
        assert z.read(name) == source.read_bytes(), f"wheel contains stale source: {name}"
    bundle_manifest_name = "local_runtime/_bundled_data/manifest.json"
    assert bundle_manifest_name in names, "runtime bundle manifest is missing"
    bundle = json.loads(z.read(bundle_manifest_name))
    # Compare with the current source manifest rather than hard-coding the
    # bundled catalog, which can change independently of this release test.
    assert bundle["items"], "runtime bundle manifest lists nothing"
    assert [(item["kind"], item["id"]) for item in bundle["items"]] == [
        (item["kind"], item["id"]) for item in declared["items"]
    ]
    for item, source in zip(bundle["items"], declared["items"], strict=True):
        assert item["version"] == source["version"]
        assert item["metadata"] == source["metadata"]
        source_root = data_root / source["path"]
        expected_files = {
            path.relative_to(source_root).as_posix(): path
            for path in source_root.rglob("*") if path.is_file() and path.name != ".DS_Store"
        }
        assert {entry["path"] for entry in item["files"]} == set(expected_files)
        assert item["files"], f"bundled {item['kind']} {item['id']} has no files"
        for entry in item["files"]:
            assert "__pycache__" not in Path(entry["path"]).parts and not entry["path"].endswith(".pyc")
            payload_name = f"local_runtime/_bundled_data/{item['path']}/{entry['path']}"
            assert payload_name in names, f"runtime bundle payload is missing: {payload_name}"
            payload = z.read(payload_name)
            assert payload == expected_files[entry["path"]].read_bytes(), payload_name
            assert hashlib.sha256(payload).hexdigest() == entry["sha256"]
    metadata_name = next(name for name in names if name.endswith(".dist-info/METADATA"))
    metadata = z.read(metadata_name).decode()
    assert "Requires-Dist: cairnly-sdk" not in metadata, metadata
    for dep in [
        "prometheus-fastapi-instrumentator",
        "opentelemetry-sdk",
        "opentelemetry-exporter-otlp-proto-http",
        "opentelemetry-instrumentation-aiohttp-client",
        "opentelemetry-instrumentation-fastapi",
        "opentelemetry-instrumentation-httpx",
    ]:
        assert f"Requires-Dist: {dep}" not in metadata, metadata
`,
      wheelPath,
      root,
    ], { stdio: 'pipe' });
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('release bootstrap generation includes constraints', () => {
  const generatedDir = join(root, '.generated', 'runtime-bootstrap');
  try {
    prepareBootstrapAssets(validReleaseEnv(), { copyVariants: false });

    for (const fileName of [
      'runtime-constraints-minimal.txt',
      'runtime-constraints-lazy-document-tools.txt',
      'runtime-constraints.txt',
    ]) {
      const generatedConstraints = readFileSync(join(generatedDir, fileName), 'utf8');
      const sourceConstraints = readFileSync(join(root, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap', fileName), 'utf8');
      assert.equal(generatedConstraints, sourceConstraints);
    }

    // SSH remotes are provisioned with the PyApp runtime binary streamed over
    // SSH — no installer script is generated or shipped anymore.
    assert.equal(existsSync(join(generatedDir, 'remote-posix-install.sh')), false);
  } finally {
    rmSync(generatedDir, { recursive: true, force: true });
  }
});

test('release bootstrap generation writes beta variant manifests', () => {
  const generatedDir = join(root, '.generated', 'runtime-bootstrap');
  const variantTargets = [
    join(root, 'apps', 'cli', 'variant.json'),
    join(root, 'packages', 'runtime-bindings', 'variant.json'),
    join(root, 'apps', 'vscode-extension', 'variant.json'),
    join(root, 'apps', 'runtime', 'local_runtime', 'variant.json'),
  ];
  const previous = new Map(variantTargets.map((target) => [
    target,
    existsSync(target) ? readFileSync(target, 'utf8') : null,
  ]));

  try {
    prepareBootstrapAssets({
      ...validReleaseEnv(),
      RELEASE_CHANNEL: 'beta',
      ELECTRON_UPDATE_CHANNEL: 'beta',
    });

    for (const target of variantTargets) {
      const manifest = readJson(target);
      assert.equal(manifest.variant, 'beta');
      assert.equal(manifest.appName, 'CairnlyBeta');
      assert.equal(manifest.appId, 'com.cairnly.beta');
      assert.equal(manifest.dataDir, 'cairnly-beta');
      assert.equal(manifest.runtimeCommand, 'cairnly-local-runtime-beta');
      assert.equal(manifest.electronUpdateChannel, 'beta');
    }
  } finally {
    for (const [target, contents] of previous.entries()) {
      if (contents === null) {
        rmSync(target, { force: true });
      } else {
        writeFileSync(target, contents);
      }
    }
    rmSync(generatedDir, { recursive: true, force: true });
  }
});

test('generated release variant manifests are gitignored', () => {
  const gitignore = readFileSync(join(root, '.gitignore'), 'utf8');
  for (const generatedPath of [
    'apps/cli/variant.json',
    'packages/runtime-bindings/variant.json',
    'apps/vscode-extension/variant.json',
    'apps/runtime/local_runtime/variant.json',
  ]) {
    assert.match(gitignore, new RegExp(`^${generatedPath.replaceAll('/', '\\/')}$`, 'm'));
  }
});

test('release script parses build and verify subcommands only', () => {
  assert.deepEqual(parseArgs(['build']), {
    command: 'build',
    only: null,
    except: null,
    channel: null,
  });
  assert.deepEqual(parseArgs(['verify', '--except=desktop', '--channel=beta']), {
    command: 'verify',
    only: null,
    except: 'desktop',
    channel: 'beta',
  });
  assert.throws(() => parseArgs(['publish']));
});

test('release script normalizes public release channels to electron updater channels', () => {
  assert.deepEqual(normalizeReleaseChannel('stable'), {
    releaseChannel: 'stable',
    electronUpdateChannel: 'latest',
  });
  assert.deepEqual(normalizeReleaseChannel('latest'), {
    releaseChannel: 'stable',
    electronUpdateChannel: 'latest',
  });
  assert.deepEqual(normalizeReleaseChannel('beta'), {
    releaseChannel: 'beta',
    electronUpdateChannel: 'beta',
  });
});

test('release env applies channel to release and updater metadata', () => {
  const previous = process.env.NPM_DIST_TAG;
  delete process.env.NPM_DIST_TAG;
  try {
    const env = releaseEnv('beta');

    assert.equal(env.RELEASE_CHANNEL, 'beta');
    assert.equal(env.CHANNEL, 'beta');
    assert.equal(env.ELECTRON_UPDATE_CHANNEL, 'beta');
    assert.equal(env.NPM_DIST_TAG, 'beta');
    assert.equal(env.CAIRNLY_VARIANT, 'beta');
    assert.equal(env.CAIRNLY_VARIANT_FILE, join(root, 'variant.beta.json'));
  } finally {
    if (previous === undefined) {
      delete process.env.NPM_DIST_TAG;
    } else {
      process.env.NPM_DIST_TAG = previous;
    }
  }
});

test('release env keeps stable on the prod variant', () => {
  const env = releaseEnv('stable');

  assert.equal(env.RELEASE_CHANNEL, 'stable');
  assert.equal(env.ELECTRON_UPDATE_CHANNEL, 'latest');
  assert.equal(env.CAIRNLY_VARIANT, 'prod');
  assert.equal(env.CAIRNLY_VARIANT_FILE, join(root, 'variant.prod.json'));
});

test('release env derives npm dist tag mechanically from channel', () => {
  const previous = process.env.NPM_DIST_TAG;
  process.env.NPM_DIST_TAG = 'latest';
  try {
    assert.equal(releaseEnv('beta').NPM_DIST_TAG, 'beta');
  } finally {
    if (previous === undefined) {
      delete process.env.NPM_DIST_TAG;
    } else {
      process.env.NPM_DIST_TAG = previous;
    }
  }
});

test('release env ignores shell VERSION overrides', () => {
  const previous = process.env.VERSION;
  process.env.VERSION = '9.9.9';
  try {
    assert.equal(releaseEnv('stable').VERSION, readFileSync(join(root, 'VERSION'), 'utf8').trim());
  } finally {
    if (previous === undefined) {
      delete process.env.VERSION;
    } else {
      process.env.VERSION = previous;
    }
  }
});

test('release version resolver separates stable and beta artifact versions', () => {
  assert.deepEqual(
    resolveReleaseVersions({ channel: 'stable', currentVersion: '0.1.20', releaseDate: '2026-05-15' }),
    {
      releaseChannel: 'stable',
      electronUpdateChannel: 'latest',
      npmDistTag: 'latest',
      releaseType: 'stable',
      runDate: '2026-05-15',
      targetReleaseDate: '2026-05-15',
      scheduledRelease: true,
      hotfix: false,
      version: '26.515.0',
      baseVersion: '26.515.0',
      dateVersion: '26.515.0',
      npmVersion: '26.515.0',
      electronVersion: '26.515.0',
      pythonPackageVersion: '26.515.0',
      pythonNormalizedVersion: '26.515.0',
      pythonNormalizedPackageVersion: '26.515.0',
      runtimeVersion: '26.515.0',
      runtimePackageVersion: '26.515.0',
      sdkVersion: '26.515.0',
      cliVersion: '26.515.0',
      cliPackageName: 'cairnly-cli',
      cliBinaryName: 'cairnly',
      desktopVersion: '26.515.0',
      vscodeVersion: '26.515.0',
      vscodePackageName: 'cairnly-vscode-extension',
      vscodeVsixFilename: 'cairnly-vscode-extension-26.515.0.vsix',
      gitTag: 'v26.515.0',
      betaNumber: null,
      hotfixNumber: null,
    },
  );

  assert.deepEqual(
    resolveReleaseVersions({ channel: 'beta', currentVersion: '0.1.20', releaseDate: '2026-05-13' }),
    {
      releaseChannel: 'beta',
      electronUpdateChannel: 'beta',
      npmDistTag: 'beta',
      releaseType: 'beta',
      runDate: '2026-05-13',
      targetReleaseDate: '2026-05-15',
      scheduledRelease: true,
      hotfix: false,
      version: '26.515.0-beta.1',
      baseVersion: '26.515.0',
      dateVersion: '26.515.0',
      npmVersion: '26.515.0-beta.1',
      electronVersion: '26.515.0-beta.1',
      pythonPackageVersion: '26.515.0b1',
      pythonNormalizedVersion: '26.515.0b1',
      pythonNormalizedPackageVersion: '26.515.0b1',
      runtimeVersion: '26.515.0-beta.1',
      runtimePackageVersion: '26.515.0b1',
      sdkVersion: '26.515.0b1',
      cliVersion: '26.515.0-beta.1',
      cliPackageName: 'cairnly-cli-beta',
      cliBinaryName: 'cairnly-beta',
      desktopVersion: '26.515.0-beta.1',
      vscodeVersion: '26.515.0-beta.1',
      vscodePackageName: 'cairnly-vscode-extension-beta',
      vscodeVsixFilename: 'cairnly-vscode-extension-beta-26.515.0-beta.1.vsix',
      gitTag: 'v26.515.0-beta.1',
      betaNumber: 1,
      hotfixNumber: null,
    },
  );
});

test('release version resolver formats date versions without semver-invalid leading zeroes', () => {
  assert.equal(dateVersion('2026-05-09'), '26.509.0');
  assert.equal(dateVersion('2026-05-11'), '26.511.0');
  assert.equal(dateVersion('2026-05-26'), '26.526.0');
});

test('release calendar targets the next Friday for beta versions', () => {
  assert.equal(isoReleaseDate(nextScheduledReleaseDate('2026-05-11')), '2026-05-15');
  assert.equal(isoReleaseDate(nextScheduledReleaseDate('2026-05-13')), '2026-05-15');

  const wednesdayBeta = resolveReleaseVersions({
    channel: 'beta',
    currentVersion: '26.515.0',
    releaseDate: '2026-05-13',
  });
  assert.equal(wednesdayBeta.version, '26.515.0-beta.1');
  assert.equal(wednesdayBeta.targetReleaseDate, '2026-05-15');
  assert.equal(wednesdayBeta.scheduledRelease, true);

  const fridayBeta = resolveReleaseVersions({
    channel: 'beta',
    currentVersion: '26.515.0',
    releaseDate: '2026-05-15',
  });
  assert.equal(fridayBeta.version, '26.522.0-beta.1');
  assert.equal(fridayBeta.targetReleaseDate, '2026-05-22');
});

test('release calendar requires scheduled stable releases unless hotfix', () => {
  assert.throws(
    () => resolveReleaseVersions({ channel: 'stable', currentVersion: '0.1.20', releaseDate: '2026-05-13' }),
    /Stable releases are scheduled for Friday/,
  );

  const hotfix = resolveReleaseVersions({
    channel: 'stable',
    currentVersion: '0.1.20',
    releaseDate: '2026-05-13',
    hotfix: true,
  });
  assert.equal(hotfix.version, '26.513.1');
  assert.equal(hotfix.baseVersion, '26.513.0');
  assert.equal(hotfix.releaseType, 'hotfix');
  assert.equal(hotfix.hotfix, true);
  assert.equal(hotfix.hotfixNumber, 1);

  const secondHotfix = resolveReleaseVersions({
    channel: 'stable',
    currentVersion: '26.513.1',
    releaseDate: '2026-05-13',
    hotfix: true,
  });
  assert.equal(secondHotfix.version, '26.513.2');
  assert.equal(secondHotfix.hotfixNumber, 2);

  const firstDayHotfix = resolveReleaseVersions({
    channel: 'stable',
    currentVersion: '0.1.20',
    releaseDate: '2026-05-01',
    hotfix: true,
  });
  assert.equal(firstDayHotfix.version, '26.501.1');

  assert.equal(dateVersion('2026-05-26'), '26.526.0');
});

test('release version resolver increments beta prerelease ids for the same target date', () => {
  const resolved = resolveReleaseVersions({
    channel: 'beta',
    currentVersion: '26.515.0-beta.2',
    releaseDate: '2026-05-13',
  });

  assert.equal(resolved.version, '26.515.0-beta.3');
  assert.equal(resolved.betaNumber, 3);
  assert.equal(resolved.pythonNormalizedVersion, '26.515.0b3');
  assert.equal(toPep440Version('26.515.0-beta.905'), '26.515.0b905');
  assert.equal(toPep440Version('26.515.0-beta.3'), '26.515.0b3');
});

test('release version env avoids Python interpreter variable names', () => {
  const env = formatEnv(resolveReleaseVersions({
    channel: 'beta',
    currentVersion: '26.515.0-beta.1',
    releaseDate: '2026-05-13',
  }));

  assert.doesNotMatch(env, /^export PYTHON_VERSION=/m);
  assert.match(env, /^export RELEASE_RUN_DATE='2026-05-13'$/m);
  assert.match(env, /^export TARGET_RELEASE_DATE='2026-05-15'$/m);
  assert.match(env, /^export PYTHON_PACKAGE_VERSION='26\.515\.0b2'$/m);
  assert.match(env, /^export PYTHON_NORMALIZED_PACKAGE_VERSION='26\.515\.0b2'$/m);
  assert.match(env, /^export CAIRNLY_RUNTIME_VERSION='26\.515\.0-beta\.2'$/m);
  assert.match(env, /^export CAIRNLY_RUNTIME_PACKAGE_VERSION='26\.515\.0b2'$/m);
  assert.match(env, /^export CAIRNLY_SDK_VERSION='26\.515\.0b2'$/m);
});

test('release version resolver rejects manual version overrides', () => {
  assert.throws(
    () => resolveReleaseVersions({ channel: 'stable', version: '1.2.3', releaseDate: '2026-05-15' }),
    /Manual version overrides are not supported/,
  );
});

test('release version check rejects beta channel on stable artifact version', () => {
  assert.throws(
    () => checkVersions({ ...releaseEnv('beta'), VERSION: '0.1.20' }),
    /Beta releases must use a prerelease version/,
  );
});

test('release script excludes debug sidecars from desktop publish artifacts', () => {
  assert.equal(isDesktopPublishArtifact('Cairnly-0.1.0-arm64.dmg'), true);
  assert.equal(isDesktopPublishArtifact('Cairnly-0.1.0-arm64.dmg.blockmap'), true);
  assert.equal(isDesktopPublishArtifact('latest-mac.yml'), true);
  assert.equal(isDesktopPublishArtifact('beta-mac.yml'), true);
  assert.equal(isDesktopPublishArtifact('builder-debug.yml'), false);
});

test('remote Windows build sync keeps top-level release prereq metadata', () => {
  const script = readFileSync(join(root, 'scripts', 'build-win-remote.sh'), 'utf8');
  assert.match(
    script,
    /--exclude '\/apps\/desktop\/release\/'/,
    'remote build may exclude generated apps/desktop/release output only',
  );
  assert.doesNotMatch(
    script,
    /--exclude 'release'/,
    'top-level release/ contains committed prereq metadata required by electron-builder',
  );
  assert.match(
    script,
    /\/release\/prereqs\.lock\.json/,
    'remote build must fail fast if prereqs.lock.json was not synced',
  );
});

test('runtime-bindings prereq lock stays in sync with the release lock', () => {
  // Two hand-maintained copies exist: release/prereqs.lock.json (consumed by
  // electron-builder extraResources + the mirror tooling) and
  // runtime-bindings/prereqs.lock.json (packed into the cairnly-runtime-bindings
  // package and read FIRST at runtime by bundledManagedToolLockCandidates).
  // They must carry the same pins — a tool present in one but not the other
  // makes the runtime fail with "Missing managed tool pin(s)".
  const releaseLock = JSON.parse(readFileSync(join(root, 'release', 'prereqs.lock.json'), 'utf8'));
  const bindingsLock = JSON.parse(readFileSync(join(root, 'packages', 'runtime-bindings', 'prereqs.lock.json'), 'utf8'));
  assert.deepEqual(
    bindingsLock,
    releaseLock,
    'runtime-bindings/prereqs.lock.json must match release/prereqs.lock.json; update both when adding or bumping a managed prereq',
  );
});

test('release script redacts secret values from output', () => {
  assert.equal(
    redact('token=super-secret-value', { TEST_RELEASE_TOKEN: 'super-secret-value' }),
    'token=<redacted>',
  );
});

test('release script only substitutes Desktop-owned package and web endpoints', () => {
  const replacements = replacementMap({});

  assert.equal(replacements.get('__CAIRNLY_WEB_CLIENT_URL__'), 'http://localhost:3000');
  for (const placeholder of [
    '__CAIRNLY_PYPI_EXTRA_INDEX_URL__',
    '__CAIRNLY_ARTIFACT_BASE_URL__',
    '__CAIRNLY_RUNTIME_API_GATEWAY_URL__',
    '__CAIRNLY_RUNTIME_REGISTRY_URL__',
    '__CAIRNLY_RUNTIME_SUPABASE_URL__',
    '__CAIRNLY_RUNTIME_SUPABASE_ANON_KEY__',
    '__CAIRNLY_WEB_CLIENT_BFF_URL__',
    '__CAIRNLY_MESH_SECRET__',
  ]) {
    assert.equal(replacements.has(placeholder), false, placeholder);
  }

  const configured = replacementMap({
    CAIRNLY_PYPI_EXTRA_INDEX_URL: 'https://pypi.example.test/simple',
    WEB_CLIENT_URL: 'https://app.example.test',
  });
  assert.equal(configured.get('__CAIRNLY_PYPI_EXTRA_INDEX_URL__'), 'https://pypi.example.test/simple');
  assert.equal(configured.get('__CAIRNLY_WEB_CLIENT_URL__'), 'https://app.example.test');
});

test('release script defaults beta runtime endpoints to local services', () => {
  const env = releaseEnv('beta');
  assert.equal(env.RUNTIME_API_GATEWAY_URL, 'http://localhost:8000');
  assert.equal(env.RUNTIME_REGISTRY_URL, 'http://localhost:8001');
  assert.equal(env.WEB_CLIENT_URL, 'http://localhost:3000');
  assert.equal(replacementMap(env).get('__CAIRNLY_WEB_CLIENT_URL__'), 'http://localhost:3000');
});

test('release script reads the source-dev web client from CAIRNLY_DEV_WEB_CLIENT_URL', () => {
  const replacements = replacementMap({
    CAIRNLY_VARIANT: 'dev',
    CAIRNLY_DEV_WEB_CLIENT_URL: 'https://dev.example.test',
  });
  assert.equal(replacements.get('__CAIRNLY_WEB_CLIENT_URL__'), 'https://dev.example.test');
  assert.equal(replacements.has('__CAIRNLY_RUNTIME_API_GATEWAY_URL__'), false);
});

test('release env check accepts complete infra values and summarizes secrets redacted', () => {
  const env = validReleaseEnv();

  assert.doesNotThrow(() => checkReleaseEnv(env, { log: false }));
  const summary = releaseEnvSummary(env);
  assert.deepEqual(
    summary.find((entry) => entry.key === 'RUNTIME_API_GATEWAY_URL'),
    {
      key: 'RUNTIME_API_GATEWAY_URL',
      value: 'https://gateway.example.test',
      source: 'RUNTIME_API_GATEWAY_URL',
    },
  );
  assert.equal(summary.find((entry) => entry.key === 'CAIRNLY_MESH_SECRET'), undefined);
  // The encrypted secrets bundle only carried the private update feed's token.
  assert.equal(summary.find((entry) => entry.key === 'CAIRNLY_DESKTOP_SECRETS_KEY'), undefined);
  assert.deepEqual(
    summary.find((entry) => entry.key === 'CAIRNLY_UPDATE_GITHUB_OWNER'),
    {
      key: 'CAIRNLY_UPDATE_GITHUB_OWNER',
      value: 'example-org',
      source: 'CAIRNLY_UPDATE_GITHUB_OWNER',
    },
  );
  assert.deepEqual(
    summary.find((entry) => entry.key === 'PYPI_INDEX_URL'),
    {
      key: 'PYPI_INDEX_URL',
      value: 'https://pypi-primary.example.test/simple/',
      source: 'PYPI_INDEX_URL',
    },
  );
  assert.deepEqual(
    summary.find((entry) => entry.key === 'RUNTIME_SUPABASE_URL'),
    {
      key: 'RUNTIME_SUPABASE_URL',
      value: 'https://supabase.example.test',
      source: 'RUNTIME_SUPABASE_URL',
    },
  );
  assert.deepEqual(
    summary.find((entry) => entry.key === 'RUNTIME_SUPABASE_ANON_KEY'),
    {
      key: 'RUNTIME_SUPABASE_ANON_KEY',
      value: '<redacted>',
      source: 'RUNTIME_SUPABASE_ANON_KEY',
    },
  );
  assert.equal(summary.find((entry) => entry.key === 'OSS_ENDPOINT_HOST'), undefined);
  assert.equal(summary.find((entry) => entry.key === 'OSS_ACCESS_KEY_SECRET'), undefined);
});

test('release env check accepts a release with no Cairnly Cloud settings', () => {
  const env = { PYPI_INDEX_URL: 'https://pypi-primary.example.test/simple/' };

  assert.doesNotThrow(() => checkReleaseEnv(env, { log: false }));
  const summary = releaseEnvSummary(env);
  for (const key of ['RUNTIME_SUPABASE_URL', 'RUNTIME_SUPABASE_ANON_KEY', 'WEB_CLIENT_BFF_URL', 'DESKTOP_UPDATE_GATEWAY_URL']) {
    assert.equal(summary.find((entry) => entry.key === key).value, '<missing>');
  }
  // Desktop updates fall back to the placeholder GitHub repository, shown as
  // such in the summary rather than failing the release.
  assert.deepEqual(
    summary.find((entry) => entry.key === 'CAIRNLY_UPDATE_GITHUB_OWNER'),
    { key: 'CAIRNLY_UPDATE_GITHUB_OWNER', value: 'OWNER', source: 'default' },
  );
  assert.equal(desktopUpdateFeedProvider(env), 'github');
  assert.equal(desktopUpdateFeedProvider({ DESKTOP_UPDATE_GATEWAY_URL: 'https://gateway.example.test' }), 'generic');
});

test('release env check accepts the unprefixed Supabase aliases', () => {
  const env = validReleaseEnv({
    RUNTIME_SUPABASE_URL: '',
    RUNTIME_SUPABASE_ANON_KEY: '',
    SUPABASE_URL: 'https://alias-supabase.example.test',
    SUPABASE_ANON_KEY: 'alias-anon-key',
  });

  assert.doesNotThrow(() => checkReleaseEnv(env, { log: false }));
  const summary = releaseEnvSummary(env);
  assert.deepEqual(
    summary.find((entry) => entry.key === 'RUNTIME_SUPABASE_URL'),
    { key: 'RUNTIME_SUPABASE_URL', value: 'https://alias-supabase.example.test', source: 'SUPABASE_URL' },
  );
  assert.equal(summary.find((entry) => entry.key === 'RUNTIME_SUPABASE_ANON_KEY').source, 'SUPABASE_ANON_KEY');
});

test('release env check accepts the older GitHub release owner spelling', () => {
  const env = validReleaseEnv({ CAIRNLY_UPDATE_GITHUB_OWNER: '', CAIRNLY_GITHUB_RELEASE_OWNER: 'legacy-org' });

  assert.doesNotThrow(() => checkReleaseEnv(env, { log: false }));
  assert.deepEqual(
    releaseEnvSummary(env).find((entry) => entry.key === 'CAIRNLY_UPDATE_GITHUB_OWNER'),
    { key: 'CAIRNLY_UPDATE_GITHUB_OWNER', value: 'legacy-org', source: 'CAIRNLY_GITHUB_RELEASE_OWNER' },
  );
});

test('release env check rejects fallback defaults unless explicitly bypassed', () => {
  assert.throws(
    () => checkReleaseEnv({}, { log: false }),
    /CAIRNLY_ALLOW_DEFAULT_RELEASE_ENV=1/,
  );

  assert.doesNotThrow(() => checkReleaseEnv({
    CAIRNLY_ALLOW_DEFAULT_RELEASE_ENV: '1',
  }, { log: false }));
});

test('release infra env loading preserves shell env overrides', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-release-env-'));
  try {
    const infraEnv = join(dir, 'infra.env');
    writeFileSync(infraEnv, [
      'RUNTIME_API_GATEWAY_URL=https://infra-gateway.example.test',
      'RUNTIME_REGISTRY_URL=https://registry.infra.example.test',
      'RUNTIME_SUPABASE_URL=https://infra-supabase.example.test',
      'RUNTIME_SUPABASE_ANON_KEY=infra-supabase-anon-key',
      'WEB_CLIENT_URL=https://infra-web.example.test',
      'WEB_CLIENT_BFF_URL=https://infra-bff.example.test',
      'PYPI_INDEX_URL=https://pypi-primary.example.test/simple/',
      'ARTIFACT_BASE_URL=https://infra-artifacts.example.test/ai_tools',
      'CAIRNLY_MESH_SECRET=infra-mesh-secret',
      'CAIRNLY_DESKTOP_SECRETS_KEY=infra-desktop-secrets-key',
      '',
    ].join('\n'));
    const env = {
      CAIRNLY_INFRA_ENV: infraEnv,
      RUNTIME_API_GATEWAY_URL: 'https://shell-gateway.example.test',
    };

    assert.equal(loadInfraEnv(env), infraEnv);
    assert.equal(env.RUNTIME_API_GATEWAY_URL, 'https://shell-gateway.example.test');
    assert.equal(env.RUNTIME_REGISTRY_URL, 'https://registry.infra.example.test');
    assert.doesNotThrow(() => checkReleaseEnv(env, { log: false }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release script does not bake desktop runtime OSS upload config', () => {
  const replacements = replacementMap({
    ...validReleaseEnv(),
    OSS_ENDPOINT_HOST: 'oss.example.test',
    OSS_BUCKET: 'image-upload-bucket',
    OSS_REGION: 'test-region',
    OSS_SCHEME: 'https',
    OSS_ACCESS_KEY_ID: 'oss-access-key-id',
    OSS_ACCESS_KEY_SECRET: 'oss-access-key-secret',
  });

  assert.equal(replacements.has('__CAIRNLY_OSS_ENDPOINT_HOST__'), false);
  assert.equal(replacements.has('__CAIRNLY_OSS_BUCKET__'), false);
  assert.equal(replacements.has('__CAIRNLY_OSS_REGION__'), false);
  assert.equal(replacements.has('__CAIRNLY_OSS_SCHEME__'), false);
  assert.equal(replacements.has('__CAIRNLY_OSS_ACCESS_KEY_ID__'), false);
  assert.equal(replacements.has('__CAIRNLY_OSS_ACCESS_KEY_SECRET__'), false);
});

test('release script does not bake runtime public secrets pointer', () => {
  const replacements = replacementMap({
    ...validReleaseEnv(),
    RUNTIME_API_GATEWAY_URL: 'https://gateway.example.test/',
    CAIRNLY_DESKTOP_SECRETS_KEY: 'desktop-secrets-key',
  });

  assert.equal(replacements.has('__CAIRNLY_PUBLIC_SECRETS_URL__'), false);
  assert.equal(replacements.has('__CAIRNLY_PUBLIC_SECRETS_KEY__'), false);

  const explicit = replacementMap({
    ...validReleaseEnv(),
    CAIRNLY_DESKTOP_SECRETS_URL: 'https://secrets.example.test/public.json',
    SECRETS_KEY: 'fallback-secrets-key',
  });
  assert.equal(explicit.has('__CAIRNLY_PUBLIC_SECRETS_URL__'), false);
  assert.equal(explicit.has('__CAIRNLY_PUBLIC_SECRETS_KEY__'), false);
});

test('web client URL honours WEB_CLIENT_URL override', () => {
  const replacements = replacementMap({ WEB_CLIENT_URL: 'https://my-web.example.com' });
  assert.equal(replacements.get('__CAIRNLY_WEB_CLIENT_URL__'), 'https://my-web.example.com');
});

test('artifact base URL is only substituted when ARTIFACT_BASE_URL is set', () => {
  assert.equal(replacementMap({}).has('__CAIRNLY_ARTIFACT_BASE_URL__'), false);
  assert.equal(
    replacementMap({ ARTIFACT_BASE_URL: 'https://artifacts.example.test/cairnly' }).get('__CAIRNLY_ARTIFACT_BASE_URL__'),
    'https://artifacts.example.test/cairnly',
  );
});

test('artifact base URL honours ARTIFACT_BASE_URL override', () => {
  const replacements = replacementMap({ ARTIFACT_BASE_URL: 'https://artifacts.example.com/foo' });
  assert.equal(replacements.get('__CAIRNLY_ARTIFACT_BASE_URL__'), 'https://artifacts.example.com/foo');
});

test('CLI package depends on runtime-bindings instead of carrying runtime payloads', () => {
  const packageJson = JSON.parse(readFileSync(join(root, 'apps', 'cli', 'package.json'), 'utf8'));
  assert.equal(packageJson.dependencies?.['cairnly-runtime-bindings'], 'workspace:*');
  assert.equal(packageJson.files.includes('scripts/runtime-bootstrap'), false);
  assert.ok(packageJson.files.includes('variant.json'));
  assert.equal(packageJson.files.includes('runtime-bin'), false);
});

test('runtime-bindings package carries runtime bootstrap assets', () => {
  const packageJson = readJson(join(root, 'packages', 'runtime-bindings', 'package.json'));
  const bootstrapDir = join(root, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap');
  const constraints = readFileSync(join(bootstrapDir, 'runtime-constraints.txt'), 'utf8');
  const minimalConstraints = readFileSync(join(bootstrapDir, 'runtime-constraints-minimal.txt'), 'utf8');
  const lazyDocumentConstraints = readFileSync(join(bootstrapDir, 'runtime-constraints-lazy-document-tools.txt'), 'utf8');

  assert.ok(packageJson.files.includes('scripts/runtime-bootstrap'));
  assert.ok(packageJson.files.includes('runtime-bin/manifest.json'));
  assert.equal(packageJson.files.includes('runtime-bin'), false);
  assert.ok(packageJson.files.includes('variant.json'));
  assert.doesNotMatch(constraints, /^cairnly-sdk==/m);
  assert.doesNotMatch(minimalConstraints, /^markdownify==|^markitdown==/m);
  assert.match(minimalConstraints, /^safecmd==/m);
  assert.match(minimalConstraints, /^shfmt-py\s@/m);
  assert.match(lazyDocumentConstraints, /^markdownify==/m);
  assert.match(lazyDocumentConstraints, /^markitdown==/m);
  assert.equal(existsSync(join(bootstrapDir, 'runtime-constraints-lazy-safe-shell.txt')), false);
  assert.match(constraints, /^pydantic-ai-slim==/m);
});

test('desktop package includes runtime constraints as extra resources', () => {
  const builderConfig = readFileSync(join(root, 'apps', 'desktop', 'electron-builder.config.cjs'), 'utf8');
  assert.match(builderConfig, /runtime-constraints\.txt/);
  assert.match(builderConfig, /runtime-constraints-minimal\.txt/);
  assert.match(builderConfig, /runtime-constraints-lazy-document-tools\.txt/);
  assert.doesNotMatch(builderConfig, /runtime-constraints-lazy-safe-shell\.txt/);
});

test('desktop package bundles only the host-arch runtime binary, not the full matrix', () => {
  const builderConfig = readFileSync(join(root, 'apps', 'desktop', 'electron-builder.config.cjs'), 'utf8');
  // The dependency's runtime-bin is still kept out of the asar.
  assert.match(builderConfig, /!node_modules\/cairnly-runtime-bindings\/runtime-bin\/\*\*/);
  // The whole runtime-bin dir (all platforms) must NOT be copied wholesale via
  // extraResources — that bundled ~312 MB into every installer.
  assert.doesNotMatch(builderConfig, /to:\s*'runtime-bin'/);
  // Instead a per-arch afterPack hook copies only the binary for the arch being
  // packed plus its canonical-manifest pointer into Resources/runtime-bin.
  assert.match(builderConfig, /require\('\.\/scripts\/host-runtime-binary\.cjs'\)/);
  assert.match(builderConfig, /copyHostRuntimeBinary\(\{/);
  assert.match(builderConfig, /arch: context\.arch/);
});

test('desktop container entrypoint builds direct workspace dependencies before packaging', () => {
  const cliSource = readFileSync(join(root, 'scripts', 'release-cli.mjs'), 'utf8');
  const branchStart = cliSource.indexOf("args.command === 'build-desktop'");
  const branchEnd = cliSource.indexOf("} else if (args.command === 'verify')", branchStart);
  const branchBody = cliSource.slice(branchStart, branchEnd);

  assert.doesNotMatch(branchBody, /buildClientCore/);
  assert.match(branchBody, /await buildRuntimeBindings\(env\)/);
  assert.ok(
    branchBody.indexOf('await buildRuntimeBindings(env)') <
      branchBody.indexOf('await packageDesktopNative(env, resolveDesktopPlatforms(env))'),
    'runtime-bindings dist must exist before Electron packaging resolves cairnly-runtime-bindings/node',
  );
});

test('the desktop installer no longer bundles a CLI', () => {
  // CLI distribution is npm-only (`npm install -g cairnly-cli[-beta]`): the
  // installer must not carry a second copy of the CLI, and the build graph
  // must not produce one for it.
  const builderConfig = readFileSync(join(root, 'apps', 'desktop', 'electron-builder.config.cjs'), 'utf8');
  assert.doesNotMatch(builderConfig, /cli\/dist\/standalone/);
  assert.doesNotMatch(builderConfig, /to:\s*'cli'/);

  const releaseSource = readFileSync(join(root, 'scripts', 'release.mjs'), 'utf8');
  assert.doesNotMatch(releaseSource, /buildCliStandalone/);
  assert.doesNotMatch(releaseSource, /dist',\s*'standalone'/);

  const cliSource = readFileSync(join(root, 'scripts', 'release-cli.mjs'), 'utf8');
  const branchStart = cliSource.indexOf("args.command === 'build-desktop'");
  const branchEnd = cliSource.indexOf("} else if (args.command === 'verify')", branchStart);
  const branchBody = cliSource.slice(branchStart, branchEnd);
  assert.doesNotMatch(branchBody, /buildCliStandalone/);
  // --stage=package still refuses to package an incomplete tree, but the
  // standalone CLI bundle is no longer part of that contract.
  assert.doesNotMatch(branchBody, /cli', 'dist', 'standalone'/);
  assert.match(branchBody, /join\(ROOT, 'apps', 'desktop', 'out'\)/);
});

test('the CLI build script no longer emits a standalone bundle', () => {
  const buildScript = readFileSync(join(root, 'apps', 'cli', 'build.mjs'), 'utf8');
  assert.doesNotMatch(buildScript, /--standalone/);
  assert.doesNotMatch(buildScript, /dist\/standalone/);
  // The npm bundle keeps its external-declared bindings specifiers: they are
  // real dependencies of the published package.
  assert.match(buildScript, /external:\s*\['cairnly-runtime-bindings',\s*'cairnly-runtime-bindings\/\*'\]/);
});

test('mac desktop package build verifies code signatures before artifact normalization', () => {
  const releaseSource = readFileSync(join(root, 'scripts', 'release.mjs'), 'utf8');
  const buildStart = releaseSource.indexOf('async function buildDesktopNative');
  const buildEnd = releaseSource.indexOf('/**\n * Build `win`/`linux` desktop targets');
  const buildBody = releaseSource.slice(buildStart, buildEnd);

  assert.match(releaseSource, /async function verifyMacDesktopCodeSign/);
  assert.match(releaseSource, /'codesign', \['--verify', '--deep', '--strict', '--verbose=4'/);
  assert.ok(
    buildBody.indexOf('await verifyMacDesktopCodeSign(platforms, signal)') <
      buildBody.indexOf('normalizeDesktopReleaseArtifacts(env)'),
    'mac code-sign verification must run before desktop artifacts are normalized',
  );
});

test('workspace dev scripts point at the shared dev variant file', () => {
  const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

  for (const name of ['dev:cli', 'dev:desktop', 'dev:desktop:attached']) {
    assert.match(packageJson.scripts[name], /CAIRNLY_VARIANT_FILE=\.\.\/\.\.\/variant\.dev\.json/);
  }
});

test('desktop-local release entrypoints stay on the canonical release CLI', () => {
  const packageJson = readJson(join(root, 'apps', 'desktop', 'package.json'));

  assert.match(packageJson.scripts.release, /release-cli\.mjs release --only=desktop --channel=stable/);
  assert.match(packageJson.scripts['release:stable'], /release-cli\.mjs release --only=desktop --channel=stable/);
  assert.match(packageJson.scripts['release:beta'], /release-cli\.mjs release --only=desktop --channel=beta/);
  assert.match(packageJson.scripts['package:stable'], /release-cli\.mjs generate --channel=stable/);
  assert.match(packageJson.scripts['package:beta'], /release-cli\.mjs generate --channel=beta/);
  assert.match(packageJson.scripts['package:stable'], /CAIRNLY_VARIANT_FILE=\.\.\/variant\.prod\.json/);
  assert.match(packageJson.scripts['package:beta'], /CAIRNLY_VARIANT_FILE=\.\.\/variant\.beta\.json/);
  assert.doesNotMatch(packageJson.scripts['release:beta'], /npm run package/);
});

test('release graph module rejects direct CLI use', () => {
  const releaseScript = readFileSync(join(root, 'scripts', 'release.mjs'), 'utf8');

  assert.match(releaseScript, /internal build graph module/);
  assert.match(releaseScript, /release-cli\.mjs/);
});

test('release version resolver names the beta CLI as a separate npm package', () => {
  // CR-001: beta ships as `cairnly-cli-beta` with bin `cairnly-beta`; stable
  // stays at `cairnly-cli` with bin `cairnly`. The resolver carries both fields
  // so `applyReleaseVersions` can rewrite cli/package.json per channel.
  const beta = resolveReleaseVersions({
    channel: 'beta',
    currentVersion: '0.1.20',
    releaseDate: '2026-05-13',
  });
  assert.equal(beta.cliPackageName, 'cairnly-cli-beta');
  assert.equal(beta.cliBinaryName, 'cairnly-beta');

  const stable = resolveReleaseVersions({
    channel: 'stable',
    currentVersion: '0.1.20',
    releaseDate: '2026-05-15',
  });
  assert.equal(stable.cliPackageName, 'cairnly-cli');
  assert.equal(stable.cliBinaryName, 'cairnly');
});

test('release env disables cross-channel updater metadata generation', () => {
  // CR-002 belt: even if a leaked shell env (or infra.env) sets
  // ELECTRON_GENERATE_ALL_CHANNELS=1, the release CLI must force it to
  // '0' so a beta build can't emit `latest.yml` and poison stable users.
  const previous = process.env.ELECTRON_GENERATE_ALL_CHANNELS;
  process.env.ELECTRON_GENERATE_ALL_CHANNELS = '1';
  try {
    assert.equal(releaseEnv('stable').ELECTRON_GENERATE_ALL_CHANNELS, '0');
    assert.equal(releaseEnv('beta').ELECTRON_GENERATE_ALL_CHANNELS, '0');
  } finally {
    if (previous === undefined) {
      delete process.env.ELECTRON_GENERATE_ALL_CHANNELS;
    } else {
      process.env.ELECTRON_GENERATE_ALL_CHANNELS = previous;
    }
  }
});

test('make bump rejects the legacy v= argument shape', () => {
  // CR-005: `make bump v=x.y.z` is gone. The Makefile must short-circuit
  // with a clear error so runbooks that still pass it get a loud failure
  // instead of silently producing today's date-based version.
  const makefile = readFileSync(join(root, 'Makefile'), 'utf8');
  assert.match(makefile, /reject-legacy-version/);
  assert.match(makefile, /explicit versions are no longer supported/);
});

// ============================================================================
// Reliability tests for the release process
// ----------------------------------------------------------------------------
// The user's brief was: "release process must always work … focus on
// reliability the most. SHOULD ALWAYS WORK." Tests below exercise the
// load-bearing release-pipeline contracts so a regression in any of them
// trips CI before it ships to users.
// ============================================================================

test('applyReleaseVersions writes channel-correct CLI and VS Code package identity', () => {
  // CR-001 / CR-003: per-channel CLI shipped as different npm packages.
  // Round-trip the apply against the real workspace, restoring every
  // file `applyReleaseVersions` touches in the finally so a test failure
  // doesn't leave the tree half-applied.
  const realPaths = [
    join(root, 'VERSION'),
    join(root, 'apps', 'cli', 'package.json'),
    join(root, 'packages', 'runtime-bindings', 'package.json'),
    join(root, 'apps', 'desktop', 'package.json'),
    join(root, 'apps', 'vscode-extension', 'package.json'),
    join(root, 'apps', 'runtime', 'pyproject.toml'),
    join(root, 'packages', 'cairnly-sdk', 'pyproject.toml'),
    join(root, 'packages', 'cairnly-sdk', 'cairnly_sdk', '__init__.py'),
    join(root, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap', 'runtime-constraints.txt'),
  ];
  const snapshots = realPaths.map((path) => ({ path, contents: readFileSync(path, 'utf8') }));
  try {
    const beta = resolveReleaseVersions({
      channel: 'beta',
      currentVersion: '0.1.20',
      releaseDate: '2026-05-13',
    });
    applyReleaseVersions(beta);

    const cliPkg = readJson(join(root, 'apps', 'cli', 'package.json'));
    assert.equal(cliPkg.name, 'cairnly-cli-beta');
    assert.deepEqual(cliPkg.bin, { 'cairnly-beta': './dist/index.js' });
    assert.equal(cliPkg.version, beta.version);
    assert.equal(cliPkg.dependencies['cairnly-runtime-bindings'], 'workspace:*');

    const runtimeBindingsPkg = readJson(join(root, 'packages', 'runtime-bindings', 'package.json'));
    assert.equal(runtimeBindingsPkg.name, 'cairnly-runtime-bindings');
    assert.equal(runtimeBindingsPkg.version, beta.version);


    const desktopPkg = readJson(join(root, 'apps', 'desktop', 'package.json'));
    assert.equal(desktopPkg.version, beta.version);
    assert.equal(desktopPkg.dependencies['cairnly-runtime-bindings'], 'workspace:*');

    const betaVscode = vscodeExtensionMetadataForChannel('beta');
    const vscodePkg = readJson(join(root, 'apps', 'vscode-extension', 'package.json'));
    assert.equal(vscodePkg.name, betaVscode.packageName);
    assert.equal(vscodePkg.displayName, betaVscode.displayName);
    assert.equal(vscodePkg.version, beta.version);
    assert.ok(vscodePkg.activationEvents.includes(`onView:${betaVscode.sidebarViewId}`));
    assert.ok(vscodePkg.activationEvents.includes(`onCommand:${betaVscode.commands.askCairnly.command}`));
    assert.equal(vscodePkg.contributes.viewsContainers.activitybar[0].id, betaVscode.activityBarId);
    assert.equal(vscodePkg.contributes.viewsContainers.activitybar[0].title, betaVscode.activityBarTitle);
    assert.equal(vscodePkg.contributes.viewsContainers.activitybar[0].icon, 'resources/activitybar.svg');
    assert.equal(vscodePkg.icon, 'resources/icon.png');
    assert.equal(vscodePkg.contributes.views[betaVscode.activityBarId][0].id, betaVscode.sidebarViewId);
    assert.equal(vscodePkg.dependencies['cairnly-runtime-bindings'], 'workspace:*');
    assert.ok(
      vscodePkg.contributes.commands.some((entry) => entry.command === betaVscode.commands.restartRuntime.command),
      'beta VS Code command ids must use the beta prefix',
    );
    assert.doesNotMatch(
      readFileSync(join(root, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap', 'runtime-constraints.txt'), 'utf8'),
      /^cairnly-sdk==/m,
    );
    const betaRuntimePyproject = readFileSync(join(root, 'apps', 'runtime', 'pyproject.toml'), 'utf8');
    assert.doesNotMatch(pyprojectDependenciesBlock(betaRuntimePyproject), /cairnly-sdk/);
    assert.match(betaRuntimePyproject, /"cairnly-sdk\[mcp,socketio,redis\]==26\.515\.0b1"/);

    // Round-trip back to stable.
    const stable = resolveReleaseVersions({
      channel: 'stable',
      currentVersion: beta.version,
      releaseDate: '2026-05-15',
    });
    applyReleaseVersions(stable);

    const cliPkgAfter = readJson(join(root, 'apps', 'cli', 'package.json'));
    assert.equal(cliPkgAfter.name, 'cairnly-cli');
    assert.deepEqual(cliPkgAfter.bin, { cairnly: './dist/index.js' });
    assert.equal(cliPkgAfter.dependencies['cairnly-runtime-bindings'], 'workspace:*');


    const desktopPkgAfter = readJson(join(root, 'apps', 'desktop', 'package.json'));
    assert.equal(desktopPkgAfter.version, stable.version);
    assert.equal(desktopPkgAfter.dependencies['cairnly-runtime-bindings'], 'workspace:*');
    assert.doesNotMatch(
      readFileSync(join(root, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap', 'runtime-constraints.txt'), 'utf8'),
      /^cairnly-sdk==/m,
    );
    const stableRuntimePyproject = readFileSync(join(root, 'apps', 'runtime', 'pyproject.toml'), 'utf8');
    assert.doesNotMatch(pyprojectDependenciesBlock(stableRuntimePyproject), /cairnly-sdk/);
    assert.match(stableRuntimePyproject, /"cairnly-sdk\[mcp,socketio,redis\]==26\.515\.0"/);

    const stableVscode = vscodeExtensionMetadataForChannel('stable');
    const vscodePkgAfter = readJson(join(root, 'apps', 'vscode-extension', 'package.json'));
    assert.equal(vscodePkgAfter.name, stableVscode.packageName);
    assert.equal(vscodePkgAfter.displayName, stableVscode.displayName);
    assert.ok(vscodePkgAfter.activationEvents.includes(`onView:${stableVscode.sidebarViewId}`));
    assert.ok(vscodePkgAfter.activationEvents.includes(`onCommand:${stableVscode.commands.askCairnly.command}`));
    assert.equal(vscodePkgAfter.contributes.viewsContainers.activitybar[0].id, stableVscode.activityBarId);
    assert.equal(vscodePkgAfter.contributes.viewsContainers.activitybar[0].icon, 'resources/activitybar.svg');
    assert.equal(vscodePkgAfter.icon, 'resources/icon.png');
    assert.equal(vscodePkgAfter.contributes.views[stableVscode.activityBarId][0].id, stableVscode.sidebarViewId);

    assert.doesNotThrow(
      () => applyReleaseVersions(stable),
      're-running a release after a partial build failure must be idempotent',
    );
  } finally {
    // Always restore the real files so a test failure doesn't leave the
    // repo in a half-applied state.
    for (const { path, contents } of snapshots) {
      writeFileSync(path, contents);
    }
  }
});

test('verify() looks for the channel-appropriate CLI tarball name', () => {
  // CR-001: the released-tooling-fix reviewer caught that verify() was
  // hardcoded to `cairnly-cli-<version>.tgz`, breaking beta builds where
  // the package is renamed to `cairnly-cli-beta`. Verify the code now reads
  // the name from cli/package.json so beta and stable both land.
  const releaseScript = readFileSync(join(root, 'scripts', 'release.mjs'), 'utf8');
  assert.doesNotMatch(
    releaseScript,
    /required\.push\(`cairnly-cli-\$\{env\.VERSION\}\.tgz`\)/,
    'verify() must not hardcode the stable CLI tarball name',
  );
  assert.match(
    releaseScript,
    /readJson\(join\(PATHS\.cli, 'package\.json'\)\)/,
    'verify() must read the CLI name from cli/package.json',
  );
  assert.match(
    releaseScript,
    /cairnly-runtime-bindings-\$\{env\.VERSION\}\.tgz/,
    'verify() must require the runtime-bindings npm tarball when that target is selected',
  );
});

test('runtime pyproject vendors cairnly-sdk and only pins it for dev', () => {
  // Runtime wheels vendor cairnly_sdk directly, so PyApp first run must not resolve
  // cairnly-sdk from a package index. The dev group keeps local editable SDK
  // ergonomics, and the release version resolver keeps that dev-only pin exact.
  const pyproject = readFileSync(join(root, 'apps', 'runtime', 'pyproject.toml'), 'utf8');
  const installDependencies = pyprojectDependenciesBlock(pyproject);
  assert.doesNotMatch(
    installDependencies,
    /cairnly-sdk/,
    'runtime install dependencies must not include cairnly-sdk; it is vendored into the wheel',
  );
  assert.doesNotMatch(
    installDependencies,
    /prometheus-fastapi-instrumentator|opentelemetry-(sdk|exporter|instrumentation)/,
    'runtime install dependencies must not include SDK observability packages',
  );
  assert.match(
    pyproject,
    /"cairnly-sdk\[[^"]+\]==\d/,
    'runtime/pyproject.toml dev group must pin cairnly-sdk with exact == operator',
  );
  assertRuntimeVendorsSdk(pyproject);
  assert.doesNotMatch(
    pyproject,
    /"cairnly-sdk\[[^"]*\]>=/,
    'runtime/pyproject.toml must not use >= for cairnly-sdk',
  );
  assert.doesNotMatch(
    pyproject,
    /"cairnly-sdk\[[^"]*\]~=/,
    'runtime/pyproject.toml must not use ~= for cairnly-sdk',
  );
});

test('uv tool install command uses exact == version pin', () => {
  // Belt: the local Node bootstrap must request `cairnly-local-runtime==<exact>`.
  // A loose pin (e.g. `>=<version>`) on a private PyPI index would let uv promote to a
  // newer version — including a beta if --prerelease were enabled by a future
  // refactor. Even without a runtime-constraints.txt file (which the
  // last stable release lacked), this exact pin keeps stable on stable.
  // (SSH remotes no longer run uv at all — they receive the PyApp runtime
  // binary over SSH.)
  const inCode = readFileSync(join(root, 'packages', 'runtime-bindings', 'src', 'node-runtime', 'runtime-bootstrap.ts'), 'utf8');
  assert.match(
    inCode,
    /`cairnly-local-runtime==\$\{targetVersion\(options\)\}`/,
    'runtime-bindings runtime-bootstrap must use exact == on cairnly-local-runtime',
  );
  // And it must never pass `--prerelease=allow` (or `--pre`)
  // — that would let uv pick up beta versions of dependencies.
  assert.doesNotMatch(inCode, /--prerelease/, 'runtime-bootstrap.ts must not pass --prerelease');
  assert.doesNotMatch(inCode, /\s--pre\s/, 'runtime-bootstrap.ts must not pass --pre');
});

test('updater channel handling refuses prereleases on the stable channel', () => {
  // CR-002 from the original review: even if a beta `latest.yml` leaked
  // onto the feed somehow, autoUpdater.allowPrerelease must be false for
  // stable users so electron-updater rejects the prerelease anyway.
  // This is the second line of defense.
  const updater = readFileSync(join(root, 'apps', 'desktop', 'src', 'main', 'updater', 'index.ts'), 'utf8');
  assert.match(
    updater,
    /applyUpdaterChannelPolicy\(autoUpdater, updateChannel\)/,
    'updater setup must apply the configured channel policy',
  );
  // What the policy sets for each channel, and which GitHub release that
  // makes electron-updater pick, is driven in
  // apps/desktop/tests/updater-channel-policy.test.mts.
});

test('nightly normalizes to its own updater feed but beta\'s storage and version line', () => {
  assert.deepEqual(normalizeReleaseChannel('nightly'), { releaseChannel: 'nightly', electronUpdateChannel: 'nightly' });
  assert.equal(artifactStorageChannel('nightly'), 'beta');
  assert.equal(artifactStorageChannel('beta'), 'beta');
  assert.equal(artifactStorageChannel('stable'), 'latest');
  assert.equal(usesPrereleaseVersions('nightly'), true);
  assert.equal(usesPrereleaseVersions('stable'), false);
});

test('isDesktopPublishArtifact accepts every channel\'s updater metadata', () => {
  // The artifact filter governs which files get uploaded from
  // desktop/release/. If it narrows back to `latest*.yml`, beta and nightly
  // builds silently fail to publish their updater metadata even after
  // `verify()` says everything is fine.
  for (const file of ['latest-mac.yml', 'beta.yml', 'beta-linux-arm64.yml', 'nightly-mac.yml', 'nightly.yml']) {
    assert.equal(isDesktopPublishArtifact(file), true, file);
  }
  assert.equal(isDesktopPublishArtifact('builder-debug.yml'), false);
  assert.equal(isDesktopPublishArtifact('builder-effective-config.yaml'), false);
});

const requireDesktopConfig = createRequire(import.meta.url);

/** Load desktop/electron-builder.config.cjs for a channel with a clean env,
 *  the same way desktop/tests/electron-builder-config.test.cjs does. */
function loadDesktopBuilderConfig(channel) {
  const configPath = join(root, 'apps', 'desktop', 'electron-builder.config.cjs');
  const previous = { ...process.env };
  Object.assign(process.env, {
    ELECTRON_UPDATE_CHANNEL: channel === 'beta' ? 'beta' : '',
    RELEASE_CHANNEL: '',
    CHANNEL: '',
    CAIRNLY_VARIANT_FILE: '',
  });
  delete requireDesktopConfig.cache[requireDesktopConfig.resolve(configPath)];
  try {
    return requireDesktopConfig(configPath);
  } finally {
    process.env = previous;
    delete requireDesktopConfig.cache[requireDesktopConfig.resolve(configPath)];
  }
}

test('channel-isolation matrix — distinct paths for every channel-keyed artifact', () => {
  // The single load-bearing assertion: for EVERY channel-keyed resource
  // (npm package, runtime home, app id, channel DMG), stable and
  // beta must land at DISTINCT names/paths. If any of these collide, a
  // beta release would overwrite the
  // corresponding stable artifact and break in-the-wild stable installs
  // on their next poll.
  const beta = resolveReleaseVersions({
    channel: 'beta',
    currentVersion: '0.1.20',
    releaseDate: '2026-05-13',
  });
  const stable = resolveReleaseVersions({
    channel: 'stable',
    currentVersion: '0.1.20',
    releaseDate: '2026-05-15',
  });

  // npm package / binary name
  assert.notEqual(stable.cliPackageName, beta.cliPackageName, 'cliPackageName must differ');
  assert.equal(stable.cliPackageName, 'cairnly-cli');
  assert.equal(beta.cliPackageName, 'cairnly-cli-beta');
  assert.notEqual(stable.cliBinaryName, beta.cliBinaryName, 'cliBinaryName must differ');

  // VS Code extension id / VSIX package name. Beta must install
  // side-by-side with stable instead of replacing cairnly.cairnly-vscode-extension.
  assert.notEqual(stable.vscodePackageName, beta.vscodePackageName, 'vscodePackageName must differ');
  assert.equal(stable.vscodePackageName, 'cairnly-vscode-extension');
  assert.equal(beta.vscodePackageName, 'cairnly-vscode-extension-beta');
  assert.notEqual(stable.vscodeVsixFilename, beta.vscodeVsixFilename, 'vscode VSIX filenames must differ');
  const stableVscode = vscodeExtensionMetadataForChannel('stable');
  const betaVscode = vscodeExtensionMetadataForChannel('beta');
  assert.notEqual(stableVscode.activityBarId, betaVscode.activityBarId, 'VS Code activity bar ids must differ');
  assert.notEqual(stableVscode.sidebarViewId, betaVscode.sidebarViewId, 'VS Code sidebar view ids must differ');
  assert.notEqual(
    stableVscode.commands.askCairnly.command,
    betaVscode.commands.askCairnly.command,
    'VS Code command ids must differ',
  );

  // electron-updater channel
  assert.notEqual(stable.electronUpdateChannel, beta.electronUpdateChannel, 'electronUpdateChannel must differ');
  assert.equal(stable.electronUpdateChannel, 'latest');
  assert.equal(beta.electronUpdateChannel, 'beta');

  // npm dist-tag
  assert.notEqual(stable.npmDistTag, beta.npmDistTag);

  // PyPI version (PEP-440): stable is plain x.y.z, beta has b<N> suffix.
  assert.equal(stable.pythonNormalizedVersion, '26.515.0');
  assert.equal(beta.pythonNormalizedVersion, '26.515.0b1');
  assert.notEqual(stable.pythonNormalizedVersion, beta.pythonNormalizedVersion);

  // Variant manifests on disk for each channel: distinct app identity,
  // dataDir, runtimeCommand, electronUpdateChannel.
  const variantStable = JSON.parse(readFileSync(join(root, 'variant.prod.json'), 'utf8'));
  const variantBeta = JSON.parse(readFileSync(join(root, 'variant.beta.json'), 'utf8'));
  for (const key of ['variant', 'appName', 'appId', 'dataDir', 'runtimeCommand', 'cliCommand', 'cliPackageName', 'electronUpdateChannel']) {
    assert.notEqual(variantStable[key], variantBeta[key], `variant.{prod,beta}.json must differ on ${key}`);
  }

  // Desktop packaged name (electron-builder extraMetadata.name): it names the
  // Windows NSIS per-user install directory and the Linux deb package, so a
  // collision makes the channels overwrite each other's installs. Stable is
  // pinned to the historical name so in-the-wild installs stay in place.
  const stableDesktop = loadDesktopBuilderConfig('stable');
  const betaDesktop = loadDesktopBuilderConfig('beta');
  assert.notEqual(stableDesktop.extraMetadata.name, betaDesktop.extraMetadata.name, 'desktop packaged name must differ');
  assert.equal(stableDesktop.extraMetadata.name, 'cairnly-desktop-client');
  assert.equal(betaDesktop.extraMetadata.name, 'cairnly-desktop-client-beta');
});

test('desktop main applies variant identity before persistent Electron state', () => {
  const identity = readFileSync(join(root, 'apps', 'desktop', 'src', 'main', 'app', 'identity.ts'), 'utf8');
  const main = readFileSync(join(root, 'apps', 'desktop', 'src', 'main', 'index.ts'), 'utf8');
  const window = readFileSync(join(root, 'apps', 'desktop', 'src', 'main', 'app', 'window.ts'), 'utf8');
  const builderConfig = readFileSync(join(root, 'apps', 'desktop', 'electron-builder.config.cjs'), 'utf8');

  const identityAt = main.indexOf('configureAppIdentity()');
  assert.ok(identityAt > 0, 'desktop main should configure app identity');
  assert.ok(
    identityAt < main.indexOf('new Store<DesktopStoreSchema>'),
    'desktop identity must be set before electron-store opens userData',
  );
  assert.match(identity, /const appName = variant\.appName/);
  assert.match(identity, /const appId = desktopAppId\(variant\.appId\)/);
  assert.match(identity, /app\.setName\(appName\)/);
  assert.match(identity, /app\.setAppUserModelId\(appId\)/);
  assert.match(identity, /app\.setAboutPanelOptions\(\{/);
  assert.match(identity, /applicationName: appName/);
  assert.match(identity, /stablePath = join\(appDataPath, appName\)/);
  assert.match(identity, /legacyStablePath = join\(appDataPath, 'zod-desktop-client'\)/);
  assert.match(identity, /migrateUserDataIfNeeded\(legacyStablePath, stablePath\)/);
  assert.match(identity, /legacyBetaPath = join\(appDataPath, 'Zod Beta'\)/);
  assert.match(identity, /migrateUserDataIfNeeded\(legacyBetaPath, betaPath\)/);
  assert.match(identity, /await cp\(source, tempPath, \{ recursive: true \}\)/);
  assert.match(identity, /await rename\(tempPath, target\)/);
  assert.match(identity, /await rm\(tempPath, \{ recursive: true, force: true \}\)/);
  assert.match(identity, /const sessionDataPath = userDataPath/);
  assert.match(identity, /app\.setPath\('userData', userDataPath\)/);
  assert.match(identity, /app\.setPath\('sessionData', sessionDataPath\)/);
  assert.match(identity, /app\.setAppLogsPath\(logsPath\)/);
  assert.match(builderConfig, /appId: desktopAppId\(variant\.appId\)/);
  assert.match(builderConfig, /productName: variant\.appName/);
  assert.match(builderConfig, /afterPack/);
  assert.match(builderConfig, /await patchMacHelperBundleNames\(context\)/);
  // The packaged app-update.yml afterPack writes is exercised by
  // apps/desktop/tests/electron-builder-config.test.cjs.
  assert.match(builderConfig, /info\.CFBundleName = helperName/);
  assert.match(window, /title: variant\.appName/);
  assert.match(window, /mainWindow\.on\('page-title-updated'/);
  assert.match(window, /mainWindow\.setTitle\(variant\.appName\)/);
});

test('CR-003: assertChannelMetadataIsClean refuses cross-channel YAML', () => {
  // Stable publish must reject any beta*.yml in its file set.
  assert.throws(
    () => assertChannelMetadataIsClean('latest', [
      'release/Cairnly-26.515.0-arm64.dmg',
      'release/latest-mac.yml',
      'release/beta-mac.yml',
    ]),
    /cross-channel updater metadata "release\/beta-mac\.yml"/,
  );
  // And vice versa.
  assert.throws(
    () => assertChannelMetadataIsClean('beta', [
      'release/CairnlyBeta-26.515.0-beta.1-arm64.dmg',
      'release/beta-mac.yml',
      'release/latest-mac.yml',
    ]),
    /cross-channel updater metadata "release\/latest-mac\.yml"/,
  );
  // Clean lists pass.
  assert.doesNotThrow(() => assertChannelMetadataIsClean('latest', [
    'release/Cairnly-26.515.0-arm64.dmg',
    'release/latest-mac.yml',
  ]));
  assert.doesNotThrow(() => assertChannelMetadataIsClean('beta', [
    'release/CairnlyBeta-26.515.0-beta.1-arm64.dmg',
    'release/beta-mac.yml',
  ]));
  // Nightly has its own metadata: beta*.yml in a nightly upload would point
  // CairnlyBeta installs at a Cairnly Nightly bundle, and vice versa.
  assert.throws(
    () => assertChannelMetadataIsClean('nightly', [
      'release/Cairnly-Nightly-26.515.0-beta.2-arm64.dmg',
      'release/nightly-mac.yml',
      'release/beta-mac.yml',
    ]),
    /cross-channel updater metadata "release\/beta-mac\.yml"/,
  );
  assert.throws(
    () => assertChannelMetadataIsClean('beta', ['release/beta-mac.yml', 'release/nightly-mac.yml']),
    /cross-channel updater metadata "release\/nightly-mac\.yml"/,
  );
  assert.doesNotThrow(() => assertChannelMetadataIsClean('nightly', [
    'release/Cairnly-Nightly-26.515.0-beta.2-arm64.dmg',
    'release/nightly-mac.yml',
  ]));
});

test('CR-001 (4th): currentVersionBinaryRegex matches the current version across all platforms', () => {
  // Stable run: version=26.515.0
  const stable = currentVersionBinaryRegex('26.515.0');
  // mac (dmg + zip, arm64/x64)
  assert.ok(stable.test('Cairnly-26.515.0-arm64.dmg'));
  assert.ok(stable.test('Cairnly-26.515.0-arm64.dmg.blockmap'));
  assert.ok(stable.test('Cairnly-26.515.0-x64.dmg'));
  assert.ok(stable.test('Cairnly-26.515.0-arm64-mac.zip'));
  assert.ok(stable.test('Cairnly-26.515.0-arm64-mac.zip.blockmap'));
  // win (NSIS — universal, no arch in the name; and per-arch)
  assert.ok(stable.test('Cairnly-Setup-26.515.0.exe'));
  assert.ok(stable.test('Cairnly-Setup-26.515.0.exe.blockmap'));
  assert.ok(stable.test('Cairnly-26.515.0-x64.exe'));
  // linux (AppImage x64=no-arch / arm64; deb uses `_<ver>_<arch>`)
  assert.ok(stable.test('Cairnly-26.515.0.AppImage'));
  assert.ok(stable.test('Cairnly-26.515.0-arm64.AppImage'));
  assert.ok(stable.test('cairnly-desktop-client_26.515.0_amd64.deb'));
  assert.ok(stable.test('cairnly-desktop-client_26.515.0_arm64.deb'));
  // Stale beta builds must NOT ride along on a stable publish — `-beta` is not
  // an arch/extension boundary, so the version token doesn't close.
  assert.ok(!stable.test('CairnlyBeta-26.515.0-beta.1-arm64.dmg'));
  assert.ok(!stable.test('CairnlyBeta-Setup-26.515.0-beta.1.exe'));
  assert.ok(!stable.test('CairnlyBeta-26.515.0-beta.1.AppImage'));
  assert.ok(!stable.test('cairnly-desktop-client-beta_26.515.0-beta.1_amd64.deb'));
  // Stale prior-version installer must NOT ride along.
  assert.ok(!stable.test('Cairnly-26.514.0-arm64.dmg'));
  assert.ok(!stable.test('Cairnly-26.515.10-arm64.dmg'));

  // Beta run: version=26.515.0-beta.1
  const beta = currentVersionBinaryRegex('26.515.0-beta.1');
  assert.ok(beta.test('CairnlyBeta-26.515.0-beta.1-arm64.dmg'));
  assert.ok(beta.test('CairnlyBeta-26.515.0-beta.1-arm64-mac.zip'));
  assert.ok(beta.test('CairnlyBeta-Setup-26.515.0-beta.1.exe'));
  assert.ok(beta.test('CairnlyBeta-26.515.0-beta.1.AppImage'));
  assert.ok(beta.test('CairnlyBeta-26.515.0-beta.1-arm64.AppImage'));
  assert.ok(beta.test('cairnly-desktop-client-beta_26.515.0-beta.1_amd64.deb'));
  // Other beta numbers must not ride along.
  assert.ok(!beta.test('CairnlyBeta-26.515.0-beta.2-arm64.dmg'));
  assert.ok(!beta.test('CairnlyBeta-Setup-26.515.0-beta.2.exe'));
  assert.ok(!beta.test('cairnly-desktop-client-beta_26.515.0-beta.2_amd64.deb'));
  // The corresponding stable build must not ride along on a beta publish.
  assert.ok(!beta.test('Cairnly-26.515.0-arm64.dmg'));
  assert.ok(!beta.test('Cairnly-Setup-26.515.0.exe'));
});

test('CR-001 (4th): selectDesktopPublishFiles returns only current stable artifacts', () => {
  withTempReleaseDir([
    '.DS_Store',
    'builder-debug.yml',
    'Cairnly-26.515.0-arm64.dmg',
    'Cairnly-26.515.0-arm64.dmg.blockmap',
    'Cairnly-26.515.0-arm64-mac.zip',
    'Cairnly-26.515.0-arm64-mac.zip.blockmap',
    'latest-mac.yml',
  ], (releaseDir) => {
    assert.deepEqual(
      selectDesktopPublishFiles('latest', '26.515.0', { releaseDir }),
      [
        'release/Cairnly-26.515.0-arm64-mac.zip',
        'release/Cairnly-26.515.0-arm64-mac.zip.blockmap',
        'release/Cairnly-26.515.0-arm64.dmg',
        'release/Cairnly-26.515.0-arm64.dmg.blockmap',
        'release/latest-mac.yml',
      ],
    );
  });
});

test('mac updater metadata keeps ARM64 on the established filename and snapshots x64 separately', () => {
  withTempReleaseDir([
    'latest-mac.yml',
  ], (releaseDir) => {
    writeMacUpdaterMetadataSnapshots('latest', new Map([
      ['arm64', 'version: 26.814.5\npath: Cairnly-26.814.5-arm64-mac.zip\n'],
      ['x64', 'version: 26.814.5\npath: Cairnly-26.814.5-mac.zip\n'],
    ]), { releaseDir });

    assert.equal(macUpdaterMetadataFilename('latest', 'arm64'), 'latest-mac.yml');
    assert.equal(macUpdaterMetadataFilename('latest', 'x64'), 'latest-mac-x86.yml');
    assert.match(readFileSync(join(releaseDir, 'latest-mac.yml'), 'utf8'), /arm64-mac\.zip/);
    assert.match(readFileSync(join(releaseDir, 'latest-mac-x86.yml'), 'utf8'), /Cairnly-26\.814\.5-mac\.zip/);
  });
});

test('mac updater metadata keeps macOS 12 installs off builds that need macOS 13', () => {
  withTempReleaseDir([
    'latest-mac.yml',
  ], (releaseDir) => {
    writeMacUpdaterMetadataSnapshots('latest', new Map([
      ['arm64', 'version: 26.814.5\npath: Cairnly-26.814.5-arm64-mac.zip\n'],
      ['x64', 'version: 26.814.5\npath: Cairnly-26.814.5-mac.zip\nminimumSystemVersion: 20.0.0'],
    ]), { releaseDir });

    // electron-updater compares this with os.release(), the Darwin version:
    // macOS 13 is Darwin 22, and macOS 12 (Darwin 21) must not take the update.
    for (const file of ['latest-mac.yml', 'latest-mac-x86.yml']) {
      const metadata = readFileSync(join(releaseDir, file), 'utf8');
      assert.equal(metadata.match(/^minimumSystemVersion: .*$/gm)?.join(), 'minimumSystemVersion: 22.0.0', file);
      assert.match(metadata, /^version: 26\.814\.5$/m, file);
    }
  });
});

test('mac updater metadata fails closed for an x64-only build', () => {
  withTempReleaseDir([
    'latest-mac.yml',
  ], (releaseDir) => {
    writeMacUpdaterMetadataSnapshots('latest', new Map([
      ['x64', 'version: 26.814.5\npath: Cairnly-26.814.5-mac.zip\n'],
    ]), { releaseDir });

    assert.equal(existsSync(join(releaseDir, 'latest-mac.yml')), false);
    assert.equal(existsSync(join(releaseDir, 'latest-mac-x86.yml')), true);
  });
});

test('mac updater metadata lists both architectures in one file for the GitHub feed', () => {
  const arm64 = [
    'version: 26.814.5',
    'files:',
    '  - url: Cairnly-26.814.5-arm64-mac.zip',
    '    sha512: arm-zip',
    '    size: 10',
    '  - url: Cairnly-26.814.5-arm64.dmg',
    '    sha512: arm-dmg',
    '    size: 11',
    'path: Cairnly-26.814.5-arm64-mac.zip',
    'sha512: arm-zip',
    "releaseDate: '2026-11-19T00:00:00.000Z'",
    '',
  ].join('\n');
  const x64 = [
    'version: 26.814.5',
    'files:',
    '  - url: Cairnly-26.814.5-mac.zip',
    '    sha512: x64-zip',
    '    size: 12',
    'path: Cairnly-26.814.5-mac.zip',
    'sha512: x64-zip',
    '',
  ].join('\n');
  withTempReleaseDir([], (releaseDir) => {
    writeMacUpdaterMetadataSnapshots('latest', new Map([['arm64', arm64], ['x64', x64]]), {
      releaseDir,
      mergeArchitectures: true,
    });

    const merged = readFileSync(join(releaseDir, 'latest-mac.yml'), 'utf8');
    const urls = [...merged.matchAll(/^ {2}- url: (.+)$/gm)].map((match) => match[1]);
    assert.deepEqual(urls, ['Cairnly-26.814.5-arm64-mac.zip', 'Cairnly-26.814.5-arm64.dmg', 'Cairnly-26.814.5-mac.zip']);
    assert.match(merged, /^path: Cairnly-26\.814\.5-arm64-mac\.zip$/m);
    assert.match(merged, /^minimumSystemVersion: 22\.0\.0$/m);
    // The gateway's separate Intel file is still written.
    assert.match(readFileSync(join(releaseDir, 'latest-mac-x86.yml'), 'utf8'), /Cairnly-26\.814\.5-mac\.zip/);
  });
  withTempReleaseDir([], (releaseDir) => {
    writeMacUpdaterMetadataSnapshots('latest', new Map([['arm64', arm64], ['x64', x64]]), { releaseDir });
    assert.doesNotMatch(readFileSync(join(releaseDir, 'latest-mac.yml'), 'utf8'), /Cairnly-26\.814\.5-mac\.zip/);
  });
});

// A stand-in for one electron-builder run: what it leaves in its output dir.
function fakeMacPack(log, { failArch, hold } = {}) {
  return async (job, env, signal, options) => {
    const out = options.env.CAIRNLY_DESKTOP_RELEASE_DIR;
    log.push(`start ${job.arch}`);
    await hold?.(job, signal);
    if (job.arch === failArch) throw new Error(`${job.arch} failed`);
    const suffix = job.arch === 'arm64' ? '-arm64' : '';
    mkdirSync(join(out, `mac${suffix}`, 'CairnlyBeta.app', 'Contents'), { recursive: true });
    for (const file of [`CairnlyBeta-1.0.0${suffix}.dmg`, `CairnlyBeta-1.0.0${suffix}.dmg.blockmap`, 'builder-debug.yml']) {
      writeFileSync(join(out, file), job.arch);
    }
    writeFileSync(join(out, 'beta-mac.yml'), `path: CairnlyBeta-1.0.0${suffix}-mac.zip\n`);
    // electron-builder's icon scratch: one per run, never an artifact.
    mkdirSync(join(out, '.icon-icns'), { recursive: true });
    log.push(`end ${job.arch}`);
  };
}

const MAC_JOBS = ['x64', 'arm64'].map((arch) => ({
  desktopPlatform: 'mac', platformKey: `darwin-${arch}`, arch, archEnvName: 'CAIRNLY_MAC_ARCH',
}));

test('mac architectures package concurrently, each into its own output and staging dir', { timeout: 10_000 }, async () => {
  const releaseDir = mkdtempSync(join(tmpdir(), 'cairnly-release-'));
  const stagingRoot = mkdtempSync(join(tmpdir(), 'cairnly-pack-'));
  try {
    const log = [];
    const dirs = [];
    let release;
    const bothStarted = new Promise((resolve) => { release = resolve; });
    const pack = fakeMacPack(log, {
      // Neither run finishes until both have started: a sequential loop would hang here.
      hold: async (job) => { if (log.length === 2) release(); await bothStarted; },
    });
    const snapshots = await packageMacJobsConcurrently(MAC_JOBS, { ELECTRON_UPDATE_CHANNEL: 'beta' }, undefined, {
      releaseDir, stagingRoot,
      pack: (job, env, signal, options) => { dirs.push(options.env); return pack(job, env, signal, options); },
    });

    assert.deepEqual(log.slice(0, 2).sort(), ['start arm64', 'start x64']);
    assert.notEqual(dirs[0].CAIRNLY_DESKTOP_RELEASE_DIR, dirs[1].CAIRNLY_DESKTOP_RELEASE_DIR);
    assert.notEqual(dirs[0].CAIRNLY_DESKTOP_STAGING_DIR, dirs[1].CAIRNLY_DESKTOP_STAGING_DIR);
    // Merged back into the layout one sequential run per arch left.
    assert.deepEqual(readdirSync(releaseDir).sort(), [
      'CairnlyBeta-1.0.0-arm64.dmg', 'CairnlyBeta-1.0.0-arm64.dmg.blockmap', 'CairnlyBeta-1.0.0.dmg', 'CairnlyBeta-1.0.0.dmg.blockmap',
      'builder-debug.yml', 'mac', 'mac-arm64',
    ]);
    assert.equal(existsSync(join(releaseDir, 'mac-arm64', 'CairnlyBeta.app')), true);
    assert.equal(readFileSync(join(releaseDir, 'builder-debug.yml'), 'utf8'), 'arm64', 'the later arch wins, as run by run');
    // Each arch's own metadata, never one run's file overwritten by the other's.
    assert.match(snapshots.get('x64'), /CairnlyBeta-1\.0\.0-mac\.zip/);
    assert.match(snapshots.get('arm64'), /CairnlyBeta-1\.0\.0-arm64-mac\.zip/);
  } finally {
    rmSync(releaseDir, { recursive: true, force: true });
    rmSync(stagingRoot, { recursive: true, force: true });
  }
});

test('a failed mac architecture stops the other and fails the build', { timeout: 10_000 }, async () => {
  const releaseDir = mkdtempSync(join(tmpdir(), 'cairnly-release-'));
  try {
    const log = [];
    const pack = fakeMacPack(log, {
      failArch: 'x64',
      // arm64 waits for an abort that only the x64 failure can deliver.
      hold: (job, signal) => job.arch === 'arm64' && new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('arm64 aborted')), { once: true });
      }),
    });
    await assert.rejects(
      packageMacJobsConcurrently(MAC_JOBS, { ELECTRON_UPDATE_CHANNEL: 'beta' }, undefined, {
        releaseDir, stagingRoot: join(releaseDir, '.staging'), pack,
      }),
      /x64 failed/,
    );
    assert.equal(log.includes('end arm64'), false);
  } finally {
    rmSync(releaseDir, { recursive: true, force: true });
  }
});

test('two mac architectures producing one artifact name is a collision, not an overwrite', async () => {
  const releaseDir = mkdtempSync(join(tmpdir(), 'cairnly-release-'));
  try {
    const pack = async (job, env, signal, options) => {
      mkdirSync(options.env.CAIRNLY_DESKTOP_RELEASE_DIR, { recursive: true });
      writeFileSync(join(options.env.CAIRNLY_DESKTOP_RELEASE_DIR, 'CairnlyBeta-1.0.0.dmg'), job.arch);
    };
    await assert.rejects(
      packageMacJobsConcurrently(MAC_JOBS, { ELECTRON_UPDATE_CHANNEL: 'beta' }, undefined, {
        releaseDir, stagingRoot: join(releaseDir, '.staging'), pack,
      }),
      /darwin-arm64.*CairnlyBeta-1\.0\.0\.dmg/,
    );
  } finally {
    rmSync(releaseDir, { recursive: true, force: true });
  }
});

test('CR-001 (4th): selectDesktopPublishFiles returns space-free beta Electron Builder artifacts', () => {
  withTempReleaseDir([
    'CairnlyBeta-26.522.0-beta.2-arm64.dmg',
    'CairnlyBeta-26.522.0-beta.2-arm64.dmg.blockmap',
    'CairnlyBeta-26.522.0-beta.2-arm64-mac.zip',
    'CairnlyBeta-26.522.0-beta.2-arm64-mac.zip.blockmap',
    'CairnlyBeta-26.522.0-beta.2.dmg',
    'CairnlyBeta-26.522.0-beta.2.dmg.blockmap',
    'CairnlyBeta-26.522.0-beta.2-mac.zip',
    'CairnlyBeta-26.522.0-beta.2-mac.zip.blockmap',
    'beta-mac.yml',
    'beta-mac-x86.yml',
  ], (releaseDir) => {
    assert.deepEqual(
      selectDesktopPublishFiles('beta', '26.522.0-beta.2', { releaseDir }),
      [
        'release/CairnlyBeta-26.522.0-beta.2-arm64-mac.zip',
        'release/CairnlyBeta-26.522.0-beta.2-arm64-mac.zip.blockmap',
        'release/CairnlyBeta-26.522.0-beta.2-arm64.dmg',
        'release/CairnlyBeta-26.522.0-beta.2-arm64.dmg.blockmap',
        'release/CairnlyBeta-26.522.0-beta.2-mac.zip',
        'release/CairnlyBeta-26.522.0-beta.2-mac.zip.blockmap',
        'release/CairnlyBeta-26.522.0-beta.2.dmg',
        'release/CairnlyBeta-26.522.0-beta.2.dmg.blockmap',
        'release/beta-mac-x86.yml',
        'release/beta-mac.yml',
      ],
    );
  });
});

test('CR-005: normalizeDesktopReleaseArtifacts rewrites spaced artifact names and metadata URLs', () => {
  withTempReleaseDir([
    'Spaced App-26.522.0-beta.2-arm64.dmg',
    'Spaced App-26.522.0-beta.2-arm64.dmg.blockmap',
    'Spaced App-26.522.0-beta.2-arm64-mac.zip',
    'Spaced App-26.522.0-beta.2-arm64-mac.zip.blockmap',
    'beta-mac.yml',
  ], (releaseDir) => {
    writeFileSync(join(releaseDir, 'beta-mac.yml'), [
      'version: 26.522.0-beta.2',
      'files:',
      '  - url: Spaced App-26.522.0-beta.2-arm64-mac.zip',
      '  - url: Spaced App-26.522.0-beta.2-arm64.dmg',
      'path: Spaced App-26.522.0-beta.2-arm64-mac.zip',
      '',
    ].join('\n'));

    const renames = normalizeDesktopReleaseArtifacts(
      { ELECTRON_UPDATE_CHANNEL: 'beta', VERSION: '26.522.0-beta.2' },
      { releaseDir },
    );

    assert.deepEqual(
      renames.map(({ from, to }) => ({ from, to })),
      [
        {
          from: 'Spaced App-26.522.0-beta.2-arm64-mac.zip',
          to: 'Spaced-App-26.522.0-beta.2-arm64-mac.zip',
        },
        {
          from: 'Spaced App-26.522.0-beta.2-arm64-mac.zip.blockmap',
          to: 'Spaced-App-26.522.0-beta.2-arm64-mac.zip.blockmap',
        },
        {
          from: 'Spaced App-26.522.0-beta.2-arm64.dmg',
          to: 'Spaced-App-26.522.0-beta.2-arm64.dmg',
        },
        {
          from: 'Spaced App-26.522.0-beta.2-arm64.dmg.blockmap',
          to: 'Spaced-App-26.522.0-beta.2-arm64.dmg.blockmap',
        },
      ],
    );
    assert.equal(artifactFilenameWithoutSpaces('Spaced App-26.522.0-beta.2-arm64.dmg'), 'Spaced-App-26.522.0-beta.2-arm64.dmg');
    assert.ok(existsSync(join(releaseDir, 'Spaced-App-26.522.0-beta.2-arm64.dmg')));
    assert.equal(existsSync(join(releaseDir, 'Spaced App-26.522.0-beta.2-arm64.dmg')), false);
    const metadata = readFileSync(join(releaseDir, 'beta-mac.yml'), 'utf8');
    assert.match(metadata, /Spaced-App-26\.522\.0-beta\.2-arm64-mac\.zip/);
    assert.match(metadata, /Spaced-App-26\.522\.0-beta\.2-arm64\.dmg/);
    assert.doesNotMatch(metadata, /Spaced App/);
  });
});

test('CR-001 (4th): selectDesktopPublishFiles rejects stale artifacts instead of silently dropping them', () => {
  withTempReleaseDir([
    'Cairnly-26.515.0-arm64.dmg',
    'latest-mac.yml',
    'CairnlyBeta-26.515.0-beta.1-arm64.dmg',
    'Cairnly-26.514.0-arm64.zip',
    'beta-mac.yml',
  ], (releaseDir) => {
    const error = captureThrown(() => selectDesktopPublishFiles('latest', '26.515.0', { releaseDir }));
    assert.match(error.message, /Refusing to publish desktop/);
    assert.match(error.message, /CairnlyBeta-26\.515\.0-beta\.1-arm64\.dmg/);
    assert.match(error.message, /Cairnly-26\.514\.0-arm64\.zip/);
    assert.match(error.message, /beta-mac\.yml/);
    assert.match(error.message, /release-cli build --channel/);
  });
});

test('CR-001 (4th): selectDesktopPublishFiles requires per-platform metadata and matching blockmaps', () => {
  withTempReleaseDir([
    'Cairnly-26.515.0-arm64.dmg.blockmap',
    'Cairnly-26.515.0-arm64.zip',
  ], (releaseDir) => {
    const error = captureThrown(() => selectDesktopPublishFiles('latest', '26.515.0', { releaseDir }));
    assert.match(error.message, /Refusing to publish desktop/);
    // A mac installer (the .zip) is present, so its updater metadata is now required.
    assert.match(error.message, /missing latest-mac\.yml/);
    assert.match(error.message, /missing blockmap\(s\): Cairnly-26\.515\.0-arm64\.zip\.blockmap/);
    assert.match(error.message, /orphan blockmap\(s\): Cairnly-26\.515\.0-arm64\.dmg\.blockmap/);
  });
});

test('selectDesktopPublishFiles requires separate metadata for a macOS Intel installer', () => {
  withTempReleaseDir([
    'Cairnly-26.515.0.dmg',
    'Cairnly-26.515.0.dmg.blockmap',
    'latest-mac.yml',
  ], (releaseDir) => {
    const error = captureThrown(() => selectDesktopPublishFiles('latest', '26.515.0', { releaseDir }));
    assert.match(error.message, /missing latest-mac-x86\.yml/);
  });
});

test('CR-007: selectDesktopPublishFiles rejects a metadata-only set with no installer', () => {
  withTempReleaseDir([
    'latest-mac.yml',
  ], (releaseDir) => {
    const error = captureThrown(() => selectDesktopPublishFiles('latest', '26.515.0', { releaseDir }));
    assert.match(error.message, /no desktop installer for VERSION=26\.515\.0/);
  });
});

test('CR-007: selectDesktopPublishFiles publishes the full mac+win+linux artifact set', () => {
  withTempReleaseDir([
    'builder-debug.yml',
    // mac (arm64 + x64)
    'CairnlyBeta-26.522.0-beta.2-arm64.dmg',
    'CairnlyBeta-26.522.0-beta.2-arm64.dmg.blockmap',
    'CairnlyBeta-26.522.0-beta.2-arm64-mac.zip',
    'CairnlyBeta-26.522.0-beta.2-arm64-mac.zip.blockmap',
    'CairnlyBeta-26.522.0-beta.2.dmg',
    'CairnlyBeta-26.522.0-beta.2.dmg.blockmap',
    'CairnlyBeta-26.522.0-beta.2-mac.zip',
    'CairnlyBeta-26.522.0-beta.2-mac.zip.blockmap',
    'beta-mac.yml',
    'beta-mac-x86.yml',
    // win (universal NSIS)
    'CairnlyBeta-Setup-26.522.0-beta.2.exe',
    'CairnlyBeta-Setup-26.522.0-beta.2.exe.blockmap',
    'beta.yml',
    // linux (AppImage x64+arm64, deb amd64+arm64)
    'CairnlyBeta-26.522.0-beta.2.AppImage',
    'CairnlyBeta-26.522.0-beta.2-arm64.AppImage',
    'cairnly-desktop-client-beta_26.522.0-beta.2_amd64.deb',
    'cairnly-desktop-client-beta_26.522.0-beta.2_arm64.deb',
    'beta-linux.yml',
  ], (releaseDir) => {
    assert.deepEqual(
      selectDesktopPublishFiles('beta', '26.522.0-beta.2', { releaseDir }),
      [
        'release/CairnlyBeta-26.522.0-beta.2-arm64-mac.zip',
        'release/CairnlyBeta-26.522.0-beta.2-arm64-mac.zip.blockmap',
        'release/CairnlyBeta-26.522.0-beta.2-arm64.AppImage',
        'release/CairnlyBeta-26.522.0-beta.2-arm64.dmg',
        'release/CairnlyBeta-26.522.0-beta.2-arm64.dmg.blockmap',
        'release/CairnlyBeta-26.522.0-beta.2-mac.zip',
        'release/CairnlyBeta-26.522.0-beta.2-mac.zip.blockmap',
        'release/CairnlyBeta-26.522.0-beta.2.AppImage',
        'release/CairnlyBeta-26.522.0-beta.2.dmg',
        'release/CairnlyBeta-26.522.0-beta.2.dmg.blockmap',
        'release/CairnlyBeta-Setup-26.522.0-beta.2.exe',
        'release/CairnlyBeta-Setup-26.522.0-beta.2.exe.blockmap',
        'release/beta-linux.yml',
        'release/beta-mac-x86.yml',
        'release/beta-mac.yml',
        'release/beta.yml',
        'release/cairnly-desktop-client-beta_26.522.0-beta.2_amd64.deb',
        'release/cairnly-desktop-client-beta_26.522.0-beta.2_arm64.deb',
      ],
    );
  });
});

test('CR-007: selectDesktopPublishFiles demands each platform ship its own updater metadata', () => {
  withTempReleaseDir([
    'CairnlyBeta-Setup-26.522.0-beta.2.exe',
    'CairnlyBeta-Setup-26.522.0-beta.2.exe.blockmap',
    'CairnlyBeta-26.522.0-beta.2.AppImage',
    'beta-mac.yml', // wrong platform's metadata — win + linux are missing theirs
  ], (releaseDir) => {
    const error = captureThrown(() => selectDesktopPublishFiles('beta', '26.522.0-beta.2', { releaseDir }));
    assert.match(error.message, /missing beta\.yml \(electron-updater metadata for the Windows/);
    assert.match(error.message, /missing beta-linux\.yml \(electron-updater metadata for the Linux/);
  });
});

test('CR-001 (5th): currentVersionWheelRegex matches only the current PEP-440 version', () => {
  // Stable run: env.VERSION=26.515.0 → pyVersion=26.515.0
  const stableRuntime = currentVersionWheelRegex('runtime', '26.515.0');
  assert.ok(stableRuntime.test('cairnly_local_runtime-26.515.0-py3-none-any.whl'));
  // Stale beta wheel must NOT ride along on a stable publish (boundary
  // matters: 26.515.0b1 starts with 26.515.0 but has no `-` after 0).
  assert.ok(!stableRuntime.test('cairnly_local_runtime-26.515.0b1-py3-none-any.whl'));
  // Older stable wheel must NOT match.
  assert.ok(!stableRuntime.test('cairnly_local_runtime-26.514.0-py3-none-any.whl'));
  // Other dist must not match.
  assert.ok(!stableRuntime.test('cairnly_sdk-26.515.0-py3-none-any.whl'));

  // Beta run: env.VERSION=26.515.0-beta.1 → pyVersion=26.515.0b1
  const betaRuntime = currentVersionWheelRegex('runtime', '26.515.0-beta.1');
  assert.ok(betaRuntime.test('cairnly_local_runtime-26.515.0b1-py3-none-any.whl'));
  // Neighboring beta number must not match.
  assert.ok(!betaRuntime.test('cairnly_local_runtime-26.515.0b2-py3-none-any.whl'));
  // The corresponding stable wheel must not match either.
  assert.ok(!betaRuntime.test('cairnly_local_runtime-26.515.0-py3-none-any.whl'));
});

test('CR-001 (5th): selectWheel returns the single current-version wheel', () => {
  withTempArtifactsDir([
    'cairnly_local_runtime-26.515.0-py3-none-any.whl',
  ], (artifactsDir) => {
    const result = selectWheel('runtime', '26.515.0', { artifactsDir });
    assert.equal(result, join(artifactsDir, 'cairnly_local_runtime-26.515.0-py3-none-any.whl'));
  });
});

test('CR-001 (5th): selectWheel rejects stale wheels (prior version) instead of silently picking one', () => {
  // Reproduces the reviewer's exact scenario: a stale prior-version wheel
  // sitting in artifacts/ alongside the current one. The pre-fix
  // `findArtifact((file) => /^cairnly_local_runtime-.*\.whl$/.test(file))`
  // would have picked the lexically-last (i.e. usually the wrong) wheel.
  withTempArtifactsDir([
    'cairnly_local_runtime-26.515.0-py3-none-any.whl',
    'cairnly_local_runtime-26.514.0-py3-none-any.whl',
  ], (artifactsDir) => {
    const error = captureThrown(() => selectWheel('runtime', '26.515.0', { artifactsDir }));
    assert.match(error.message, /Refusing to publish runtime wheel/);
    assert.match(error.message, /stale runtime wheel\(s\) in artifacts\/: cairnly_local_runtime-26\.514\.0-py3-none-any\.whl/);
    assert.match(error.message, /release-cli build/);
  });
});

test('CR-001 (5th): selectWheel rejects a stale beta wheel on a stable publish', () => {
  // The boundary regex is what makes this safe — `26.515.0` substring
  // appears in `26.515.0b1` but the trailing `-` after the version
  // segment differs.
  withTempArtifactsDir([
    'cairnly_local_runtime-26.515.0-py3-none-any.whl',
    'cairnly_local_runtime-26.515.0b1-py3-none-any.whl',
  ], (artifactsDir) => {
    const error = captureThrown(() => selectWheel('runtime', '26.515.0', { artifactsDir }));
    assert.match(error.message, /stale runtime wheel\(s\)/);
    assert.match(error.message, /cairnly_local_runtime-26\.515\.0b1-py3-none-any\.whl/);
  });
});

test('CR-001 (5th): selectWheel fail-closes when no wheel for the current version exists', () => {
  withTempArtifactsDir([
    'cairnly_local_runtime-26.514.0-py3-none-any.whl',
  ], (artifactsDir) => {
    const error = captureThrown(() => selectWheel('runtime', '26.515.0', { artifactsDir }));
    assert.match(error.message, /no runtime wheel for VERSION=26\.515\.0/);
    assert.match(error.message, /PEP-440 26\.515\.0/);
    // Also reports the stale wheel sitting alongside.
    assert.match(error.message, /stale runtime wheel/);
  });
});

test('CR-001 (5th): selectWheel fail-closes when multiple wheels for the same version exist', () => {
  // Defensive: belt-and-suspenders against an upstream that emitted two
  // wheels for the same version (broken build, hand-renamed file, etc.).
  withTempArtifactsDir([
    'cairnly_local_runtime-26.515.0-py3-none-any.whl',
    'cairnly_local_runtime-26.515.0-py3-none-macosx_11_0_arm64.whl',
  ], (artifactsDir) => {
    const error = captureThrown(() => selectWheel('runtime', '26.515.0', { artifactsDir }));
    assert.match(error.message, /multiple runtime wheels match/);
  });
});

test('CR-001 (5th): selectWheel uses the right dist name per target (sdk vs runtime)', () => {
  withTempArtifactsDir([
    'cairnly_sdk-26.515.0-py3-none-any.whl',
    'cairnly_local_runtime-26.515.0-py3-none-any.whl',
  ], (artifactsDir) => {
    // Each call must select its own dist, not cross over.
    const sdk = selectWheel('sdk', '26.515.0', { artifactsDir });
    assert.match(sdk, /cairnly_sdk-26\.515\.0-/);
    const runtime = selectWheel('runtime', '26.515.0', { artifactsDir });
    assert.match(runtime, /cairnly_local_runtime-26\.515\.0-/);
  });
});

test('verify-runtime-wheels maps managed targets to uv resolver platforms', () => {
  assert.equal(runtimeWheelPythonPlatform('darwin-arm64'), 'aarch64-apple-darwin');
  assert.equal(runtimeWheelPythonPlatform('darwin-x64'), 'x86_64-apple-darwin');
  assert.equal(runtimeWheelPythonPlatform('linux-arm64'), 'aarch64-unknown-linux-gnu');
  assert.equal(runtimeWheelPythonPlatform('linux-x64'), 'x86_64-unknown-linux-gnu');
  assert.equal(runtimeWheelPythonPlatform('win32-x64'), 'x86_64-pc-windows-msvc');
  assert.throws(() => runtimeWheelPythonPlatform('win32-arm64'), /Unsupported runtime wheel target/);
  assert.throws(() => runtimeWheelPythonPlatform('freebsd-x64'), /Unsupported runtime wheel target/);
});

test('verify-runtime-wheels defaults to the full runtime binary target matrix', () => {
  assert.deepEqual(runtimeWheelTargets(), [
    'darwin-arm64',
    'darwin-x64',
    'linux-arm64',
    'linux-x64',
    'win32-x64',
  ]);
});

test('runtime uv indexes preserve managed primary and fallback priority', () => {
  assert.deepEqual(
    runtimeUvIndexArgs(
      'https://pypi-primary.example.test/simple/',
      'https://pypi.example.test/simple',
    ),
    [
      '--index',
      'https://pypi-primary.example.test/simple/',
      '--default-index',
      'https://pypi.example.test/simple',
    ],
  );
  assert.deepEqual(
    runtimeUvIndexArgs('https://pypi.example.test/simple', null),
    ['--default-index', 'https://pypi.example.test/simple'],
  );
});

test('verify-runtime-wheels resolves against the primary index with a configured fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-wheel-verify-'));
  const constraintsPath = join(dir, 'runtime-constraints.txt');
  writeFileSync(constraintsPath, [
    '# Generated fixture',
    'anyio==4.12.1',
    '',
  ].join('\n'));

  const seen = [];
  try {
    const results = verifyRuntimeWheels(
      {
        VERSION: '26.605.0-beta.5',
        PYPI_INDEX_URL: 'https://pypi-primary.example.test/simple/',
        CAIRNLY_PYPI_EXTRA_INDEX_URL: 'https://pypi.example.test/simple',
        // Public PyPI is NOT used as a fallback without --allow-public-downloads.
        UV_EXTRA_INDEX_URL: 'https://pypi.org/simple',
      },
      {
        file: constraintsPath,
        positional: ['linux-arm64', 'darwin-arm64'],
      },
      {
        spawnSync: (command, args, options) => {
          const requirementsPath = args.at(-1);
          const requirements = readFileSync(requirementsPath, 'utf8');
          seen.push({ command, args, options, requirements });
          return { status: 0, stdout: 'resolved\n', stderr: '' };
        },
      },
    );

    assert.deepEqual(results.map((result) => [result.target, result.pythonPlatform, result.ok]), [
      ['linux-arm64', 'aarch64-unknown-linux-gnu', true],
      ['darwin-arm64', 'aarch64-apple-darwin', true],
    ]);
    assert.equal(seen.length, 2);
    assert.ok(seen.every((entry) => entry.command === 'uv'));
    assert.ok(seen.every((entry) => entry.args[0] === 'pip'));
    assert.ok(seen.every((entry) => entry.args[1] === 'compile'));
    assert.ok(seen.every((entry) => entry.args.includes('--only-binary')));
    assert.ok(seen.every((entry) => entry.args.includes(':all:')));
    assert.ok(seen.every((entry) => entry.args.includes('--no-python-downloads')));
    assert.ok(seen.every((entry) => entry.args.includes('--index')));
    assert.ok(seen.every((entry) => entry.args.includes('https://pypi-primary.example.test/simple/')));
    assert.ok(seen.every((entry) => entry.args.includes('--default-index')));
    assert.ok(seen.every((entry) => entry.args.includes('https://pypi.example.test/simple')));
    assert.ok(seen.every((entry) => !entry.args.includes('--index-url')));
    assert.ok(seen.every((entry) => !entry.args.includes('--extra-index-url')));
    assert.ok(seen.every((entry) => entry.options.env.UV_EXTRA_INDEX_URL === undefined));
    assert.ok(seen.every((entry) => entry.options.env.UV_NO_CONFIG === '1'));
    assert.ok(seen.every((entry) => /cairnly-local-runtime==26\.605\.0b5/.test(entry.requirements)));
    assert.ok(seen.every((entry) => !/cairnly-sdk==/.test(entry.requirements)));
    assert.ok(seen.every((entry) => /anyio==4\.12\.1/.test(entry.requirements)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify-runtime-wheels uses only the primary index when no private fallback is set', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-wheel-fallback-'));
  const constraintsPath = join(dir, 'runtime-constraints.txt');
  writeFileSync(constraintsPath, ['aiofile==3.9.0', ''].join('\n'));

  const seen = [];
  try {
    verifyRuntimeWheels(
      {
        VERSION: '26.605.0-beta.5',
        PYPI_INDEX_URL: 'https://pypi-primary.example.test/simple/',
        PYPI_EXTRA_INDEX_URL: 'https://pypi.org/simple',
      },
      { file: constraintsPath, positional: ['linux-arm64'] },
      {
        spawnSync: (command, args) => {
          seen.push({ command, args });
          return { status: 0, stdout: 'resolved\n', stderr: '' };
        },
      },
    );

    const { args } = seen[0];
    assert.equal(args.includes('--index'), false);
    assert.equal(args[args.indexOf('--default-index') + 1], 'https://pypi-primary.example.test/simple/');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify-runtime-wheels can explicitly override the fallback index', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-wheel-explicit-fallback-'));
  const constraintsPath = join(dir, 'runtime-constraints.txt');
  writeFileSync(constraintsPath, ['aiofile==3.9.0', ''].join('\n'));

  const seen = [];
  try {
    verifyRuntimeWheels(
      {
        VERSION: '26.605.0-beta.5',
        PYPI_INDEX_URL: 'https://pypi-primary.example.test/simple/',
      },
      {
        extraIndexUrl: 'https://mirror.example.test/pypi/simple/',
        file: constraintsPath,
        positional: ['linux-arm64'],
      },
      {
        spawnSync: (command, args) => {
          seen.push({ command, args });
          return { status: 0, stdout: 'resolved\n', stderr: '' };
        },
      },
    );

    const { args } = seen[0];
    assert.equal(args[args.indexOf('--index') + 1], 'https://pypi-primary.example.test/simple/');
    assert.equal(args[args.indexOf('--default-index') + 1], 'https://mirror.example.test/pypi/simple/');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// "Beta cannot update 0.1.20" — explicit end-to-end isolation proof.
// ----------------------------------------------------------------------------
// Existing 0.1.20 stable users must not be affected by any future beta
// publish. The previous channel-isolation tests cover each mechanism in
// isolation; the tests below walk the full scenario and pin each path
// closed in one place, so a future regression on ANY guard fails this
// specific test (and the error message points operators at the regression).
//
// For 0.1.20 to pick up a beta, one of these would have to happen:
//   (A) electron-updater on the 0.1.20 stable client fetches a `latest.yml`
//       that points at a beta version instead of the linked stable metadata.
//   (B) The 0.1.20 runtime bootstrap pulls a beta wheel from PyPI.
//   (C) The 0.1.20 npm CLI silently auto-updates to a beta-tagged package.
//   (D) The user-facing "latest" DMG mirror gets flipped to a beta.
// Each is closed off by a specific guard, asserted below.
// ============================================================================

test('isolationCheck: live working tree matches current release channel', () => {
  // Drive the live preflight against the real working tree in the channel
  // implied by VERSION. Release branches may be staged for either stable or
  // beta, and the isolation check should agree with the active tree.
  const version = readFileSync(join(root, 'VERSION'), 'utf8').trim();
  const releaseChannel = isPrereleaseVersion(version) ? 'beta' : 'stable';
  const env = {
    VERSION: version,
    ELECTRON_UPDATE_CHANNEL: releaseChannel === 'beta' ? 'beta' : 'latest',
    RELEASE_CHANNEL: releaseChannel,
  };
  // Skip if the working tree doesn't have the freshly-built artifacts
  // (CI may run without them). If it does, the check must pass.
  const desktopReleaseDir = join(root, 'apps', 'desktop', 'release');
  if (!existsSync(desktopReleaseDir)) return;
  const issues = isolationCheck(env);
  // The artifacts/desktop dir may legitimately have stale wheels in CI;
  // the test pins only that there's no CHANNEL contamination: version,
  // metadata, CLI package name, and variant files must all agree.
  const channelLeaks = issues.filter((issue) => (
    /channel=.*but VERSION/.test(issue)
      || /metadata for another channel/i.test(issue)
      || /cli\/package\.json name=.*but channel=.*expects/i.test(issue)
      || /variant=.*but channel=.*expects/i.test(issue)
  ));
  assert.deepEqual(channelLeaks, [], `${releaseChannel} working tree must have no channel leaks; saw: ${channelLeaks.join('; ')}`);
});

test('isolationCheck: detects channel/version mismatch (stable channel with prerelease VERSION)', () => {
  const env = {
    VERSION: '26.515.0-beta.1',
    ELECTRON_UPDATE_CHANNEL: 'latest',
    RELEASE_CHANNEL: 'stable',
  };
  const issues = isolationCheck(env);
  assert.ok(
    issues.some((issue) => /channel=stable but VERSION=26\.515\.0-beta\.1 is a prerelease/.test(issue)),
    `expected channel/version mismatch issue; saw: ${issues.join('; ')}`,
  );
});

test('isolationCheck: detects channel/version mismatch (beta channel with stable VERSION)', () => {
  const env = {
    VERSION: '26.515.0',
    ELECTRON_UPDATE_CHANNEL: 'beta',
    RELEASE_CHANNEL: 'beta',
  };
  const issues = isolationCheck(env);
  assert.ok(
    issues.some((issue) => /channel=beta but VERSION=26\.515\.0 is not a PEP-440 prerelease/.test(issue)),
    `expected channel/version mismatch issue; saw: ${issues.join('; ')}`,
  );
});

test('isolationCheck: requires env.VERSION', () => {
  const issues = isolationCheck({ ELECTRON_UPDATE_CHANNEL: 'latest', RELEASE_CHANNEL: 'stable' });
  assert.ok(
    issues.some((issue) => /requires env\.VERSION/.test(issue)),
    `expected missing-VERSION issue; saw: ${issues.join('; ')}`,
  );
});

test('isolationCheck: scoped desktop publish does not require unrelated wheel artifacts', () => {
  const constraintsDir = mkdtempSync(join(tmpdir(), 'cairnly-constraints-'));
  const constraintsPath = join(constraintsDir, 'runtime-constraints.txt');
  writeFileSync(constraintsPath, 'aiofile==3.9.0\n');
  try {
    withTempReleaseDir([
      'Cairnly-26.515.0-arm64.dmg',
      'Cairnly-26.515.0-arm64.dmg.blockmap',
      'Cairnly-26.515.0-arm64-mac.zip',
      'Cairnly-26.515.0-arm64-mac.zip.blockmap',
      'latest-mac.yml',
    ], (releaseDir) => {
      const issues = isolationCheck({
        VERSION: '26.515.0',
        ELECTRON_UPDATE_CHANNEL: 'latest',
        RELEASE_CHANNEL: 'stable',
      }, {
        targets: ['desktop'],
        releaseDir,
        artifactsDir: join(constraintsDir, 'missing-artifacts'),
        constraintsPath,
        variantSiblings: [],
      });
      assert.deepEqual(issues, []);
    });
  } finally {
    rmSync(constraintsDir, { recursive: true, force: true });
  }
});

test('isolationCheck: scoped runtime-bindings publish rejects direct sdk constraints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bindings-isolation-'));
  const packagePath = join(dir, 'package.json');
  const constraintsPath = join(dir, 'runtime-constraints.txt');
  try {
    writeFileSync(packagePath, JSON.stringify({ name: 'cairnly-runtime-bindings', version: '26.515.0-beta.1' }));
    writeFileSync(constraintsPath, 'aiofile==3.9.0\n');

    const env = {
      VERSION: '26.515.0-beta.1',
      ELECTRON_UPDATE_CHANNEL: 'beta',
      RELEASE_CHANNEL: 'beta',
    };
    assert.deepEqual(isolationCheck(env, {
      targets: ['runtime-bindings'],
      runtimeBindingsPackagePath: packagePath,
      runtimeBindingsConstraintsPath: constraintsPath,
      variantSiblings: [],
    }), []);

    writeFileSync(constraintsPath, 'cairnly-sdk==26.514.0\n');
    const issues = isolationCheck(env, {
      targets: ['runtime-bindings'],
      runtimeBindingsPackagePath: packagePath,
      runtimeBindingsConstraintsPath: constraintsPath,
      variantSiblings: [],
    });
    assert.ok(
      issues.some((issue) => /runtime-bindings runtime-constraints\.txt must not include cairnly-sdk/.test(issue)),
      `expected stale runtime-bindings constraints issue; saw: ${issues.join('; ')}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Idempotent npm publish (rerun of a partially-completed release)
// ----------------------------------------------------------------------------
// A rerun of the cli-npm-release step (publish succeeded, but e.g. the public
// dependency mirror failed and the job was retried) used to die at the
// publish stage with "You cannot publish over the previously published
// versions" — npm refuses every same-version republish. Registry versions are
// immutable, so an already-published version is a satisfied precondition, not
// a failure: publish must skip it and let the pipeline continue (mirror,
// verify), so job reruns are safe.
// ============================================================================
