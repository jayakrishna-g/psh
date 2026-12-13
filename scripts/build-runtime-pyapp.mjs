#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Single source of truth for managed prereq artifact naming, shared with the
// tooling that serves them, so the build resolves the same artifact paths.
import { prereqArtifactRelpaths, resolvePrereqArchiveType, resolvePrereqUpstreamUrl } from './prereq-artifacts.mjs';
import { runtimeUvIndexArgs, runtimeWheelPythonPlatform } from './runtime-wheels.mjs';
import { assertFastMcpPackageAlignment } from './runtime-constraints.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PATHS = {
  generated: join(ROOT, '.generated', 'runtime-pyapp'),
  runtime: join(ROOT, 'apps', 'runtime'),
  runtimeBindings: join(ROOT, 'packages', 'runtime-bindings'),
  runtimeBindingsConstraints: join(ROOT, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap', 'runtime-constraints.txt'),
  runtimeBindingsMinimalConstraints: join(ROOT, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap', 'runtime-constraints-minimal.txt'),
  prereqsLock: join(ROOT, 'config', 'prereqs.lock.json'),
};
const DEFAULT_PYAPP_SOURCE_DIR = join(PATHS.generated, 'pyapp-source');
const DEFAULT_PYAPP_VERSION = '0.29.0';
const DEFAULT_PYPI_INDEX_URL = 'https://pypi.org/simple';

const DEFAULT_PACKAGE_DIRS = [
  PATHS.runtimeBindings,
];
const DISTRIBUTION_PREFETCH_TIMEOUT_MS = 300_000;
const DISTRIBUTION_PREFETCH_RETRIES = 2;
const OFFLINE_RUNTIME_INSTALL_RETRY_DELAYS_MS = Object.freeze([5_000, 15_000, 30_000]);
const OFFLINE_RUNTIME_IMAGE_SCHEMA_VERSION = 1;
// Optional dependency groups baked into the offline image; none today.
function offlineRuntimeDependencyGroups() {
  return [];
}
// Artifact base and package indexes are environment config. The package index
// defaults to public PyPI; an extra index is only used when configured.
const PUBLIC_URL_PATTERNS = [
  /(^|\.)github\.com$/i,
  /(^|\.)githubusercontent\.com$/i,
  /(^|\.)pypi\.org$/i,
  /(^|\.)pythonhosted\.org$/i,
  /(^|\.)astral\.sh$/i,
];

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// Populate process.env from the `config/infra.env` without
// overriding values already set in the environment. Mirrors the loader used by
// electron-builder/release-cli so build-time config (ARTIFACT_BASE_URL,
// PYPI_INDEX_URL, …) is sourced consistently.
function loadInfraEnv() {
  const candidates = [
    process.env.PSH_INFRA_ENV ? resolve(process.env.PSH_INFRA_ENV) : null,
    resolve(ROOT, 'config', 'infra.env'),
  ].filter(Boolean);
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const assignment = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
      const eq = assignment.indexOf('=');
      if (eq <= 0) continue;
      const key = assignment.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || process.env[key] !== undefined) continue;
      let value = assignment.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      process.env[key] = value;
    }
    return file;
  }
  return null;
}

function readPackageVersion(packageDir) {
  return readJson(join(packageDir, 'package.json')).version;
}

function pyprojectVersion(runtimeDir = PATHS.runtime) {
  const match = readFileSync(join(runtimeDir, 'pyproject.toml'), 'utf8').match(/^version\s*=\s*"([^"]+)"/m);
  return match?.[1] ?? null;
}

function pythonPackageVersion(value) {
  return String(value || '').replace(/(\d+(?:\.\d+)+)-beta\.(\d+)$/, '$1b$2');
}

function normalizeReleaseVersion(value) {
  return String(value || '').replace(/(\d+)b(\d+)$/, '$1-beta.$2');
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveRuntimeProjectPath(options = {}) {
  if (options.projectPath) return resolve(options.projectPath);
  const runtimeVersion = pythonPackageVersion(options.runtimeVersion || pyprojectVersion());
  const artifactsDir = resolve(
    options.artifactsDir
      || process.env.PSH_RUNTIME_WHEEL_ARTIFACTS_DIR
      || join(ROOT, 'artifacts'),
  );
  if (!existsSync(artifactsDir)) return '';
  const pattern = new RegExp(`^psh_local_runtime-${escapeRegex(runtimeVersion)}-.+\\.whl$`);
  const matches = readdirSync(artifactsDir).filter((name) => pattern.test(name)).sort();
  if (matches.length === 1) return join(artifactsDir, matches[0]);
  if (matches.length > 1) {
    throw new Error(`Multiple runtime project wheels match psh_local_runtime-${runtimeVersion}: ${matches.join(', ')}`);
  }
  return '';
}

function readVariant(env = process.env) {
  if (env.PSH_VARIANT_FILE && existsSync(env.PSH_VARIANT_FILE)) {
    return readJson(env.PSH_VARIANT_FILE);
  }
  const generated = join(ROOT, 'packages', 'runtime-bindings', 'variant.json');
  if (existsSync(generated)) return readJson(generated);
  const name = String(env.PSH_VARIANT || '').trim();
  if (name === 'beta') return { runtimeCommand: 'psh-local-runtime-beta' };
  if (name === 'nightly') return { runtimeCommand: 'psh-local-runtime-nightly' };
  if (name === 'dev') return { runtimeCommand: 'psh-local-runtime-dev' };
  return { runtimeCommand: 'psh-local-runtime' };
}

function runtimePlatformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

function runtimeExecutableName(command, platform = process.platform) {
  if (platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(command)) {
    return `${command}.exe`;
  }
  return command;
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function filenameFromUrl(value) {
  try {
    const segments = new URL(value).pathname.split('/').filter(Boolean);
    return segments.at(-1) || '';
  } catch {
    return '';
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function envValue(...values) {
  for (const value of values) {
    const trimmed = String(value ?? '').trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function parseBool(value) {
  return value === true || value === '1' || String(value).toLowerCase() === 'true';
}

function joinUrl(base, relpath) {
  return `${String(base).replace(/\/+$/, '')}/${String(relpath).replace(/^\/+/, '')}`;
}

const LINUX_GLIBC_BASELINE = '2.17';

// Rust target triple per platform key. Linux/Windows cross-link through zig
// (cargo-zigbuild); Apple targets link with the host clang on macOS. This lets a
// single host produce the full matrix without Docker or per-target containers.
const RUST_TARGET_BY_PLATFORM_KEY = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'win32-x64': 'x86_64-pc-windows-gnu',
};

function rustTargetForPlatformKey(platformKey) {
  return RUST_TARGET_BY_PLATFORM_KEY[platformKey] || null;
}

function isLinuxTriple(triple) {
  return /linux-gnu/.test(triple || '');
}

function isLinuxPlatformKey(platformKey) {
  return /^linux-/.test(platformKey || '');
}

function cargoTargetForPlatformKey(platformKey) {
  const triple = rustTargetForPlatformKey(platformKey);
  if (!triple) return null;
  if (isLinuxTriple(triple)) return `${triple}.${LINUX_GLIBC_BASELINE}`;
  return triple;
}

function cargoTargetOutputDirNames(target) {
  if (!target) return [];
  const withoutGlibcVersion = target.replace(/\.\d+\.\d+$/, '');
  return withoutGlibcVersion === target ? [target] : [withoutGlibcVersion, target];
}

function rustupTargetForCargoTarget(target) {
  return cargoTargetOutputDirNames(target)[0] || target || '<target>';
}

function isAppleTriple(triple) {
  return /apple-darwin/.test(triple || '');
}

function isWindowsTriple(triple) {
  return /windows/.test(triple || '');
}

// Whether the target must be cross-linked with zig. Apple targets use the host
// clang. Linux always uses cargo-zigbuild so the shipped launcher has a stable
// glibc floor instead of inheriting the CI image's libc symbol requirements.
function needsZig(triple, hostPlatform = process.platform) {
  if (!triple || isAppleTriple(triple)) return false;
  if (/linux/.test(triple)) return true;
  if (isWindowsTriple(triple) && hostPlatform === 'win32') return false;
  return true;
}

function shouldResolveRustTargetForBuild(platformKey, hostPlatformKey, forceZig) {
  return platformKey !== hostPlatformKey || forceZig === true || isLinuxPlatformKey(platformKey);
}

function readPrereqSpec(name, lockPath = PATHS.prereqsLock) {
  if (!existsSync(lockPath)) return null;
  const spec = readJson(lockPath)[name];
  return spec && typeof spec === 'object' && !Array.isArray(spec) ? spec : null;
}

function platformIsLocked(spec, platformKey) {
  if (!spec) return false;
  return Array.isArray(spec.platforms) && spec.platforms.includes(platformKey);
}

function managedPrereqUrl({ artifactBaseUrl, name, version, platformKey, tag = '', allowPublicDownloads = false }) {
  // Without a mirror, a build that allows public downloads fetches the same
  // artifact from its upstream release (python-build-standalone, uv).
  if (!artifactBaseUrl && allowPublicDownloads) {
    return resolvePrereqUpstreamUrl(name, version, platformKey, tag) || null;
  }
  // ARTIFACT_BASE_URL is a required build-time string (from infra.env). It is
  // only needed when resolving managed prereqs — explicit --distribution-source
  // /--uv-source skip this path entirely.
  if (!artifactBaseUrl) {
    throw new Error('ARTIFACT_BASE_URL is required to resolve managed prereqs. Set it in infra.env (or pass --artifact-base-url, or provide explicit --distribution-source/--uv-source).');
  }
  // Resolve via the shared prereq naming (upstream basename), so the build
  // points at the same layout the artifact host serves — uv lands on its PyApp name
  // (uv-<triple>.<ext>) and python on its cpython basename.
  const [relpath] = prereqArtifactRelpaths(name, version, platformKey, tag);
  if (!relpath) return null;
  return joinUrl(artifactBaseUrl, relpath);
}

function parseArgs(argv) {
  const args = {
    inputBinary: process.env.PSH_RUNTIME_PYAPP_INPUT || null,
    outputDir: null,
    platform: process.platform,
    arch: process.arch,
    command: null,
    target: process.env.PYAPP_TARGET || null,
    pyappSourceDir: process.env.PYAPP_SOURCE_DIR || null,
    pyappSourceArchive: process.env.PYAPP_SOURCE_ARCHIVE || null,
    pyappSourceUrl: process.env.PYAPP_SOURCE_URL || null,
    pyappVersion: process.env.PYAPP_VERSION || DEFAULT_PYAPP_VERSION,
    // Local wheel folders for packages no index serves (psh-sdk, psh-ripgrep).
    findLinks: String(process.env.PSH_RUNTIME_FIND_LINKS || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
    cargoRoot: null,
    cargoTargetDir: process.env.CARGO_TARGET_DIR || null,
    artifactBaseUrl: envValue(process.env.ARTIFACT_BASE_URL),
    pythonVersion: process.env.PYAPP_PYTHON_VERSION || process.env.PYTHON_VERSION || '3.12',
    indexUrl: envValue(
      process.env.PSH_PYPI_INDEX_URL,
      process.env.PYPI_INDEX_URL,
      DEFAULT_PYPI_INDEX_URL,
    ),
    extraIndexUrl: envValue(
      process.env.PSH_PYPI_EXTRA_INDEX_URL,
      process.env.PYPI_EXTRA_INDEX_URL,
      process.env.UV_EXTRA_INDEX_URL,
    ),
    projectPath: envValue(process.env.PYAPP_PROJECT_PATH, process.env.PSH_RUNTIME_PROJECT_WHEEL),
    distributionSource: envValue(process.env.PYAPP_DISTRIBUTION_SOURCE),
    distributionPath: envValue(process.env.PYAPP_DISTRIBUTION_PATH),
    distributionPathPrefix: envValue(process.env.PYAPP_DISTRIBUTION_PATH_PREFIX),
    distributionEmbed: process.env.PYAPP_DISTRIBUTION_EMBED === undefined
      ? null
      : parseBool(process.env.PYAPP_DISTRIBUTION_EMBED),
    uvEnabled: process.env.PYAPP_UV_ENABLED === undefined ? true : parseBool(process.env.PYAPP_UV_ENABLED),
    uvSource: envValue(process.env.PYAPP_UV_SOURCE),
    uvArtifactName: envValue(process.env.PYAPP__UV_ARTIFACT_NAME, process.env.PYAPP_UV_ARTIFACT_NAME),
    offlineBundle: process.env.PSH_RUNTIME_OFFLINE_BUNDLE === undefined
      ? null
      : parseBool(process.env.PSH_RUNTIME_OFFLINE_BUNDLE),
    // null = auto (zig only for cross linux/windows). --zig/--no-zig force it.
    zig: process.env.PYAPP_USE_ZIG === undefined ? null : parseBool(process.env.PYAPP_USE_ZIG),
    allowPublicDownloads: parseBool(process.env.PYAPP_ALLOW_PUBLIC_DOWNLOADS),
    dryRun: false,
    preserveOutput: false,
    packageDirs: [],
    skipPackageCopy: false,
    preservePackageRuntimeBin: false,
    emitEnv: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    const takeValue = (flag) => {
      const next = argv[index + 1];
      if (!next || next.startsWith('--')) throw new Error(`${flag} requires a value`);
      index += 1;
      return next;
    };
    if (value === '--input-binary') args.inputBinary = resolve(takeValue(value));
    else if (value.startsWith('--input-binary=')) args.inputBinary = resolve(value.slice('--input-binary='.length));
    else if (value === '--output-dir') args.outputDir = resolve(takeValue(value));
    else if (value.startsWith('--output-dir=')) args.outputDir = resolve(value.slice('--output-dir='.length));
    else if (value === '--platform') args.platform = takeValue(value);
    else if (value.startsWith('--platform=')) args.platform = value.slice('--platform='.length);
    else if (value === '--arch') args.arch = takeValue(value);
    else if (value.startsWith('--arch=')) args.arch = value.slice('--arch='.length);
    else if (value === '--command') args.command = takeValue(value);
    else if (value.startsWith('--command=')) args.command = value.slice('--command='.length);
    else if (value === '--target') args.target = takeValue(value);
    else if (value.startsWith('--target=')) args.target = value.slice('--target='.length);
    else if (value === '--pyapp-source-dir') args.pyappSourceDir = resolve(takeValue(value));
    else if (value.startsWith('--pyapp-source-dir=')) args.pyappSourceDir = resolve(value.slice('--pyapp-source-dir='.length));
    else if (value === '--pyapp-source-archive') args.pyappSourceArchive = resolve(takeValue(value));
    else if (value.startsWith('--pyapp-source-archive=')) args.pyappSourceArchive = resolve(value.slice('--pyapp-source-archive='.length));
    else if (value === '--pyapp-source-url') args.pyappSourceUrl = takeValue(value);
    else if (value.startsWith('--pyapp-source-url=')) args.pyappSourceUrl = value.slice('--pyapp-source-url='.length);
    else if (value === '--pyapp-version') args.pyappVersion = takeValue(value);
    else if (value.startsWith('--pyapp-version=')) args.pyappVersion = value.slice('--pyapp-version='.length);
    else if (value === '--cargo-root') args.cargoRoot = resolve(takeValue(value));
    else if (value.startsWith('--cargo-root=')) args.cargoRoot = resolve(value.slice('--cargo-root='.length));
    else if (value === '--cargo-target-dir') args.cargoTargetDir = resolve(takeValue(value));
    else if (value.startsWith('--cargo-target-dir=')) args.cargoTargetDir = resolve(value.slice('--cargo-target-dir='.length));
    else if (value === '--artifact-base-url') args.artifactBaseUrl = takeValue(value);
    else if (value.startsWith('--artifact-base-url=')) args.artifactBaseUrl = value.slice('--artifact-base-url='.length);
    else if (value === '--python-version') args.pythonVersion = takeValue(value);
    else if (value.startsWith('--python-version=')) args.pythonVersion = value.slice('--python-version='.length);
    else if (value === '--index-url') args.indexUrl = takeValue(value);
    else if (value.startsWith('--index-url=')) args.indexUrl = value.slice('--index-url='.length);
    else if (value === '--extra-index-url') args.extraIndexUrl = takeValue(value);
    else if (value.startsWith('--extra-index-url=')) args.extraIndexUrl = value.slice('--extra-index-url='.length);
    else if (value === '--project-path') args.projectPath = resolve(takeValue(value));
    else if (value.startsWith('--project-path=')) args.projectPath = resolve(value.slice('--project-path='.length));
    else if (value === '--distribution-source') args.distributionSource = takeValue(value);
    else if (value.startsWith('--distribution-source=')) args.distributionSource = value.slice('--distribution-source='.length);
    else if (value === '--distribution-path') args.distributionPath = resolve(takeValue(value));
    else if (value.startsWith('--distribution-path=')) args.distributionPath = resolve(value.slice('--distribution-path='.length));
    else if (value === '--distribution-path-prefix') args.distributionPathPrefix = takeValue(value);
    else if (value.startsWith('--distribution-path-prefix=')) args.distributionPathPrefix = value.slice('--distribution-path-prefix='.length);
    else if (value === '--distribution-embed') args.distributionEmbed = true;
    else if (value === '--no-distribution-embed') args.distributionEmbed = false;
    else if (value === '--uv-enabled') args.uvEnabled = true;
    else if (value === '--uv-source') args.uvSource = takeValue(value);
    else if (value.startsWith('--uv-source=')) args.uvSource = value.slice('--uv-source='.length);
    else if (value === '--uv-artifact-name') args.uvArtifactName = takeValue(value);
    else if (value.startsWith('--uv-artifact-name=')) args.uvArtifactName = value.slice('--uv-artifact-name='.length);
    else if (value === '--offline-bundle') args.offlineBundle = true;
    else if (value === '--no-offline-bundle') args.offlineBundle = false;
    else if (value === '--zig') args.zig = true;
    else if (value === '--no-zig') args.zig = false;
    else if (value === '--allow-public-downloads') args.allowPublicDownloads = true;
    else if (value === '--dry-run') args.dryRun = true;
    else if (value === '--preserve-output') args.preserveOutput = true;
    else if (value === '--package-dir') args.packageDirs.push(resolve(takeValue(value)));
    else if (value.startsWith('--package-dir=')) args.packageDirs.push(resolve(value.slice('--package-dir='.length)));
    else if (value === '--skip-package-copy') args.skipPackageCopy = true;
    else if (value === '--preserve-package-runtime-bin') args.preservePackageRuntimeBin = true;
    else if (value === '--emit-env') args.emitEnv = true;
    else if (value === '-h' || value === '--help') args.help = true;
    else throw new Error(`Unknown argument: ${value}`);
  }
  return args;
}

function usage() {
  return `
Usage:
  node scripts/build-runtime-pyapp.mjs [options]

Builds a PyApp launcher for psh-local-runtime and stages it into package
runtime-bin/ directories.

Options:
  --input-binary PATH        Copy an already-built PyApp launcher instead of running cargo.
  --pyapp-source-dir PATH    Build from a local PyApp source checkout with cargo build.
                             If omitted, a managed PyApp source checkout is prepared.
  --pyapp-source-archive PATH
                             Local PyApp crate/source tarball used to prepare
                             .generated/runtime-pyapp/pyapp-source when source
                             builds are required.
  --pyapp-source-url URL     PyApp crate/source tarball URL used when source
                             builds are required and no local source/archive exists.
                             Defaults to crates.io for the pinned version.
  --pyapp-version VERSION    PyApp crate version (default: ${DEFAULT_PYAPP_VERSION}).
  --target TRIPLE            Rust target triple. Auto-derived per platform for
                             cross builds; PyApp source is prepared automatically.
  --cargo-target-dir PATH    Cargo target directory for source builds.
  --output-dir PATH          Output root (default: .generated/runtime-pyapp/<platform>-<arch>).
  --platform NAME            Platform key component (default: process.platform).
  --arch NAME                Architecture key component (default: process.arch).
  --command NAME             Runtime command/executable name (default: variant runtimeCommand).
  --artifact-base-url URL    Managed prereq artifact base (default: ARTIFACT_BASE_URL).
  --python-version VERSION   PyApp-managed Python version (default: 3.12).
  --index-url URL            Package index for runtime deps (default: public PyPI).
  --extra-index-url URL      Optional fallback index (default: none).
  --project-path PATH        Runtime wheel to embed with PyApp. Defaults to the
                             current psh_local_runtime wheel in artifacts/.
  --distribution-source URL  Mirrored Python distribution archive.
  --distribution-path PATH   Local Python distribution archive. Implies embedding in PyApp.
  --distribution-path-prefix PATH
                             Prefix inside the Python archive, e.g. "python" for our mirrored python-build-standalone tarballs.
  --distribution-embed       Embed the remote Python distribution into the executable.
                             This is the default for remote Python distributions.
  --no-distribution-embed    Keep the Python distribution remote so PyApp fetches it on first run.
  --uv-enabled               Let PyApp use uv for environment/project install.
  --uv-source URL            Mirrored uv archive used when --uv-enabled is set.
  --uv-artifact-name NAME    Expected upstream uv archive name. Must equal the
                             --uv-source filename (host/alias the artifact under
                             its upstream name; PyApp is no longer patched).
  --offline-bundle           Embed Python, the runtime wheel, and core dependencies
                             in one network-independent launcher.
                             This is the default for launchers built from source.
  --no-offline-bundle        Keep the legacy first-run package installation model.
  --zig                      Force cargo-zigbuild for cross-linking.
  --no-zig                   Force plain cargo build (native runner / no zig).
  --package-dir PATH         Package directory to receive runtime-bin/. Can be repeated.
                             Defaults to runtime-bindings.
  --skip-package-copy        Only build/copy into the staging output directory.
  --preserve-package-runtime-bin
                             Merge into existing package runtime-bin contents instead of cleaning generated artifacts first.
  --allow-public-downloads   Permit PyApp runtime downloads from public defaults.
  --emit-env                 Print the PyApp build environment.
  --dry-run                  Print commands/env without running cargo.
`;
}

function assertRuntimeInputs(options) {
  if (!options.runtimeVersion) throw new Error('Unable to read runtime version from runtime/pyproject.toml');
  if (!existsSync(PATHS.runtimeBindingsConstraints)) {
    throw new Error(`Missing runtime constraints file: ${PATHS.runtimeBindingsConstraints}`);
  }
  if (!existsSync(PATHS.runtimeBindingsMinimalConstraints)) {
    throw new Error(`Missing minimal runtime constraints file: ${PATHS.runtimeBindingsMinimalConstraints}`);
  }
  for (const [path, label] of [
    [PATHS.runtimeBindingsMinimalConstraints, 'runtime-constraints-minimal.txt'],
    [PATHS.runtimeBindingsConstraints, 'runtime-constraints.txt'],
  ]) {
    assertFastMcpPackageAlignment(readFileSync(path, 'utf8'), label);
  }
  if (!options.indexUrl) {
    throw new Error('A PyPI index URL is required. Set PSH_PYPI_INDEX_URL/PYPI_INDEX_URL or pass --index-url.');
  }
  if (options.distributionPath && !existsSync(options.distributionPath)) {
    throw new Error(`Python distribution archive does not exist: ${options.distributionPath}`);
  }
  if (options.inputBinary && !existsSync(options.inputBinary)) {
    throw new Error(`PyApp launcher input does not exist: ${options.inputBinary}`);
  }
  if (!options.inputBinary && !options.dryRun && !options.projectPath) {
    throw new Error('A psh-local-runtime project wheel is required. Run build:runtime first or pass --project-path.');
  }
  if (options.projectPath && !existsSync(options.projectPath)) {
    throw new Error(`Runtime project wheel does not exist: ${options.projectPath}`);
  }
  if (options.pyappSourceDir && !existsSync(join(options.pyappSourceDir, 'Cargo.toml'))) {
    throw new Error(`PyApp source dir does not contain Cargo.toml: ${options.pyappSourceDir}`);
  }
  if (options.inputBinary && options.offlineBundle) {
    throw new Error('--offline-bundle cannot retrofit an existing --input-binary; build the launcher from source.');
  }
  if (options.offlineBundle && options.distributionEmbed === false) {
    throw new Error('--offline-bundle requires an embedded Python distribution.');
  }
  assertUvSourceMatchesUpstreamName(options);
}

// The uv source URL filename must already be the upstream archive name, so
// PyApp's stock build.rs (filename_from_url) bakes the correct value. Checked
// early (before any source download) so a misnamed artifact fails fast.
function assertUvSourceMatchesUpstreamName(options) {
  if (
    options.uvEnabled
    && options.uvSource
    && options.uvArtifactName
    && filenameFromUrl(options.uvSource) !== options.uvArtifactName
    && !options.inputBinary
  ) {
    throw new Error(
      `--uv-source filename (${filenameFromUrl(options.uvSource) || '<none>'}) must match the upstream uv archive name (${options.uvArtifactName}). `
      + 'Host/alias the uv artifact under its upstream name (e.g. uv-aarch64-unknown-linux-gnu.tar.gz) rather than patching PyApp.',
    );
  }
}

// We always build from a prepared PyApp source checkout so our embedded-wheel
// constraint patch applies equally to host-native and cross-platform binaries.
function sourceBuildRequired(options) {
  return Boolean(!options.inputBinary && !options.pyappSourceDir);
}

function applyPyappSourceDefault(options) {
  if (!sourceBuildRequired(options)) return options;
  const sourceDir = options.defaultPyappSourceDir || DEFAULT_PYAPP_SOURCE_DIR;
  if (!existsSync(join(sourceDir, 'Cargo.toml'))) return options;
  return {
    ...options,
    pyappSourceDir: sourceDir,
  };
}

function pyappSourceDownloadUrl(options) {
  return options.pyappSourceUrl
    || `https://crates.io/api/v1/crates/pyapp/${options.pyappVersion || DEFAULT_PYAPP_VERSION}/download`;
}

async function downloadFile(url, destination) {
  console.log(`[runtime-pyapp] fetch ${url}`);
  const response = await fetch(url, {
    headers: {
      'user-agent': 'psh-runtime-pyapp-builder',
    },
  });
  if (!response.ok) {
    throw new Error(`Failed to download PyApp source ${url}: HTTP ${response.status}`);
  }
  mkdirSync(dirname(destination), { recursive: true });
  const part = `${destination}.part-${process.pid}`;
  try {
    writeFileSync(part, Buffer.from(await response.arrayBuffer()));
    renameSync(part, destination);
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
}

function findExtractedPyappSource(extractDir) {
  for (const entry of readdirSync(extractDir)) {
    const candidate = join(extractDir, entry);
    if (existsSync(join(candidate, 'Cargo.toml')) && existsSync(join(candidate, 'build.rs'))) {
      return candidate;
    }
  }
  throw new Error(`PyApp source archive did not contain a source directory with Cargo.toml and build.rs: ${extractDir}`);
}

const PYAPP_EMBEDDED_WHEEL_CONSTRAINT_PATCH_MARKER = 'PSH_EMBEDDED_WHEEL_CONSTRAINT_PATCH';
const PYAPP_PROJECT_PATH_DEPENDENCY_FILE_PATCH_MARKER = 'PSH_PROJECT_PATH_DEPENDENCY_FILE_PATCH';

function applyProjectPathDependencyFilePatch(sourceDir) {
  const buildPath = join(sourceDir, 'build.rs');
  const source = readFileSync(buildPath, 'utf8');
  if (source.includes(PYAPP_PROJECT_PATH_DEPENDENCY_FILE_PATCH_MARKER)) return false;

  const target = [
    '    if !local_path.is_empty() {',
    '        set_project_dependency_file("");',
  ].join('\n');
  const replacement = [
    '    if !local_path.is_empty() {',
    `        // ${PYAPP_PROJECT_PATH_DEPENDENCY_FILE_PATCH_MARKER}: preserve the embedded`,
    '        // dependency file when the runtime project is embedded as a wheel,',
    '        // so install_project can force those pins as constraints.',
    '        let dependency_file = env::var("PYAPP_PROJECT_DEPENDENCY_FILE").unwrap_or_default();',
    '        if dependency_file.is_empty() {',
    '            set_project_dependency_file("");',
    '        } else {',
    '            set_project_dependency_file(&dependency_file);',
    '        }',
  ].join('\n');

  if (!source.includes(target)) {
    throw new Error(`PyApp source layout changed; could not apply project dependency file patch to ${buildPath}`);
  }
  writeFileSync(buildPath, source.replace(target, replacement));
  return true;
}

function applyEmbeddedWheelConstraintPatch(sourceDir) {
  const distributionPath = join(sourceDir, 'src', 'distribution.rs');
  const source = readFileSync(distributionPath, 'utf8');
  if (source.includes(PYAPP_EMBEDDED_WHEEL_CONSTRAINT_PATCH_MARKER)) return false;

  const target = [
    '        command.arg(apply_project_features(',
    '            temp_path.to_string_lossy().as_ref().to_string(),',
    '        ));',
  ].join('\n');
  const replacement = [
    target,
    '',
    `        // ${PYAPP_EMBEDDED_WHEEL_CONSTRAINT_PATCH_MARKER}: when the project is`,
    '        // embedded as a wheel, PyApp normally installs that wheel directly and',
    '        // does not consume PYAPP_PROJECT_DEPENDENCY_FILE. Write the embedded',
    '        // dependency file beside the wheel and force it as a constraint so raw',
    '        // launcher execution cannot resolve newer incompatible transitive deps.',
    '        let dependency_file = app::project_dependency_file();',
    '        if !dependency_file.is_empty() {',
    '            let dependency_path = dir.path().join(app::project_dependency_file_name());',
    '            let mut dependency_f = fs::File::create(&dependency_path).with_context(|| {',
    '                format!("unable to create dependency constraint file: {}", &dependency_path.display())',
    '            })?;',
    '            dependency_f.write(dependency_file.as_bytes()).with_context(|| {',
    '                format!("unable to write dependency constraint file: {}", &dependency_path.display())',
    '            })?;',
    '            command.args(["--constraint", dependency_path.to_string_lossy().as_ref()]);',
    '        }',
  ].join('\n');

  if (!source.includes(target)) {
    throw new Error(`PyApp source layout changed; could not apply embedded wheel constraint patch to ${distributionPath}`);
  }
  writeFileSync(distributionPath, source.replace(target, replacement));
  return true;
}

function patchPyappSource(sourceDir) {
  const buildPatched = applyProjectPathDependencyFilePatch(sourceDir);
  const distributionPatched = applyEmbeddedWheelConstraintPatch(sourceDir);
  if (buildPatched || distributionPatched) {
    console.log(`[runtime-pyapp] patched PyApp source for embedded wheel constraints: ${sourceDir}`);
  }
  return sourceDir;
}

async function preparePyappSourceDefault(options) {
  const withExistingSource = applyPyappSourceDefault(options);
  if (withExistingSource.pyappSourceDir) {
    return {
      ...withExistingSource,
      pyappSourceDir: patchPyappSource(withExistingSource.pyappSourceDir),
    };
  }
  if (!sourceBuildRequired(options)) return withExistingSource;

  const sourceDir = options.defaultPyappSourceDir || DEFAULT_PYAPP_SOURCE_DIR;
  const sourceVersion = options.pyappVersion || DEFAULT_PYAPP_VERSION;
  const archivePath = options.pyappSourceArchive
    ? resolve(options.pyappSourceArchive)
    : join(PATHS.generated, `pyapp-${sourceVersion}.crate`);
  if (!existsSync(archivePath)) {
    await downloadFile(pyappSourceDownloadUrl(options), archivePath);
  }

  // Extract beside the destination: rename cannot cross file systems (EXDEV),
  // and a source dir elsewhere, such as a tmpfs /tmp, is often another one.
  const extractDir = join(dirname(sourceDir), `.pyapp-source-extract-${process.pid}-${Date.now()}`);
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  try {
    await run('tar', ['-xzf', archivePath, '-C', extractDir], { env: options.env || process.env });
    const extractedSource = findExtractedPyappSource(extractDir);
    rmSync(sourceDir, { recursive: true, force: true });
    renameSync(extractedSource, sourceDir);
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }

  return {
    ...options,
    pyappSourceDir: patchPyappSource(sourceDir),
  };
}

function applyManagedPrereqDefaults(rawOptions, platformKey) {
  const options = { ...rawOptions };
  const pythonSpec = readPrereqSpec('python');
  const uvSpec = readPrereqSpec('uv');
  if (!options.distributionSource && !options.distributionPath && pythonSpec?.version) {
    options.distributionSource = managedPrereqUrl({
      artifactBaseUrl: options.artifactBaseUrl,
      name: 'python',
      version: pythonSpec.version,
      platformKey,
      tag: pythonSpec.tag || '',
      allowPublicDownloads: options.allowPublicDownloads,
    });
    if (!options.distributionPathPrefix) options.distributionPathPrefix = 'python';
  }
  if (options.distributionSource && !options.distributionPath && options.distributionEmbed === null) {
    options.distributionEmbed = true;
  }
  if (options.offlineBundle) {
    // The completed Python image already contains every baseline dependency.
    // PyApp must not download or invoke uv on the target machine.
    options.distributionEmbed = options.distributionEmbed !== false;
    options.uvEnabled = false;
    options.uvSource = '';
    options.uvArtifactName = '';
  }
  if (options.uvEnabled && !options.uvSource && uvSpec?.version) {
    // Resolves to the upstream uv basename (uv-<triple>.<ext>) so PyApp's stock
    // build.rs (filename_from_url) bakes the correct PYAPP__UV_ARTIFACT_NAME. No patch.
    options.uvSource = managedPrereqUrl({
      artifactBaseUrl: options.artifactBaseUrl,
      name: 'uv',
      version: uvSpec.version,
      platformKey,
      tag: uvSpec.tag || '',
      allowPublicDownloads: options.allowPublicDownloads,
    });
    // The uv source is already the upstream-named URL, so its basename is the
    // name PyApp's build.rs expects — no second hand-maintained triple map.
    if (!options.uvArtifactName) options.uvArtifactName = filenameFromUrl(options.uvSource);
  }
  options.managedPrereqs = {
    python: pythonSpec
      ? {
          version: pythonSpec.version,
          locked: platformIsLocked(pythonSpec, platformKey),
        }
      : null,
    uv: uvSpec
      ? {
          version: uvSpec.version,
          locked: platformIsLocked(uvSpec, platformKey),
        }
      : null,
  };
  return options;
}

function isPublicUrl(value) {
  if (!value || value === 'null') return false;
  try {
    const host = new URL(value).hostname;
    return PUBLIC_URL_PATTERNS.some((pattern) => pattern.test(host));
  } catch {
    return false;
  }
}

// The Python distribution and uv binary come from ARTIFACT_BASE_URL unless
// public downloads are allowed. The package index is the operator's choice
// (public PyPI by default) and is not checked here.
function assertNoPublicRuntimeDownloads(options) {
  if (options.allowPublicDownloads) return;
  const issues = [];
  if (!options.distributionSource && !options.distributionPath) {
    issues.push('PyApp would use its default Python distribution source; pass --distribution-source/--distribution-path or --allow-public-downloads.');
  }
  for (const [label, value] of [
    ['--distribution-source', options.distributionSource],
    ['--uv-source', options.uvEnabled ? options.uvSource : null],
  ]) {
    if (isPublicUrl(value)) issues.push(`${label} points at a public URL (${value}).`);
  }
  if (options.uvEnabled && !options.uvSource) {
    issues.push('PyApp uv mode would use its default uv source; pass --uv-source or --allow-public-downloads.');
  }
  if (issues.length > 0) {
    throw new Error(`Refusing PyApp build with public runtime build/download sources:\n- ${issues.join('\n- ')}`);
  }
}

function copyConstraintsToRequirements(options) {
  const requirementsPath = join(options.workDir, 'runtime-requirements.txt');
  const constraintSources = [PATHS.runtimeBindingsMinimalConstraints];
  const constraints = constraintSources
    .flatMap((path) => readFileSync(path, 'utf8').split(/\r?\n/))
    .filter((line) => {
      const trimmed = line.trim();
      return !/^psh-local-runtime==/i.test(trimmed)
        && !/^psh-sdk==/i.test(trimmed)
        && !/^-e\s+\.$/i.test(trimmed);
    });
  writeFileSync(
    requirementsPath,
    [
      ...constraints,
      '',
    ].join('\n'),
  );
  return requirementsPath;
}

function defaultDistributionPythonPath(options) {
  if (options.platform === 'win32') return 'python.exe';
  return 'bin/python3';
}

function shouldPrefetchRemoteDistribution(options) {
  return Boolean(
    !options.inputBinary &&
    !options.dryRun &&
    options.distributionEmbed &&
    options.distributionSource &&
    !options.distributionPath,
  );
}

async function fetchArchive(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(DISTRIBUTION_PREFETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw Object.assign(
      new Error(`HTTP ${response.status} ${response.statusText}`.trim()),
      { status: response.status },
    );
  }
  return Buffer.from(await response.arrayBuffer());
}

function shouldRetryPrefetch(error) {
  const status = Number(error?.status || 0);
  return !status || status === 429 || status >= 500;
}

/** Download `url` into `destinationDir`, retrying transient failures; returns the file path. */
async function downloadDistributionArchive(url, destinationDir) {
  const filename = filenameFromUrl(url)
    || `python-distribution-${createHash('sha256').update(url).digest('hex')}.archive`;
  const destination = join(destinationDir, filename);
  const part = `${destination}.part`;
  mkdirSync(destinationDir, { recursive: true });

  let lastError = null;
  for (let attempt = 0; attempt <= DISTRIBUTION_PREFETCH_RETRIES; attempt += 1) {
    try {
      const bytes = await fetchArchive(url);
      writeFileSync(part, bytes);
      renameSync(part, destination);
      console.log(`[runtime-pyapp] prefetched Python distribution ${filename}`);
      return destination;
    } catch (error) {
      rmSync(part, { force: true });
      lastError = error;
      if (attempt >= DISTRIBUTION_PREFETCH_RETRIES || !shouldRetryPrefetch(error)) break;
      await sleep(500 * (attempt + 1));
    }
  }

  throw new Error(
    `Failed to prefetch Python distribution ${url}: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

async function prefetchRemoteDistributionForBuild(options) {
  if (!shouldPrefetchRemoteDistribution(options)) return options;
  const destination = await downloadDistributionArchive(
    options.distributionSource,
    join(options.workDir, 'embedded-distributions'),
  );
  return {
    ...options,
    pyappDistributionPath: destination,
    prefetchedDistributionFromSource: true,
    distributionPythonPath: options.distributionPythonPath
      || options.env?.PYAPP_DISTRIBUTION_PYTHON_PATH
      || defaultDistributionPythonPath(options),
  };
}

function pythonMajorMinor(version) {
  const match = String(version || '').match(/^(\d+)\.(\d+)/);
  if (!match) throw new Error(`Offline runtime bundle requires a major.minor Python version, received: ${version}`);
  return `${match[1]}.${match[2]}`;
}

function offlineRuntimeImagePaths(options, imageRoot) {
  const prefix = String(options.distributionPathPrefix || '').replace(/^[/\\]+|[/\\]+$/g, '');
  const prefixRoot = prefix ? join(imageRoot, prefix) : imageRoot;
  const pythonVersion = pythonMajorMinor(options.pythonVersion);
  const pythonRelative = options.distributionPythonPath || defaultDistributionPythonPath(options);
  const sitePackagesRelative = options.platform === 'win32'
    ? join('Lib', 'site-packages')
    : join('lib', `python${pythonVersion}`, 'site-packages');
  return {
    pythonVersion,
    prefixRoot,
    pythonPath: join(prefixRoot, pythonRelative),
    sitePackagesPath: join(prefixRoot, sitePackagesRelative),
    metadataPath: join(prefixRoot, 'psh-runtime-image.json'),
  };
}

function materializeOfflineRuntimeScripts(options, paths) {
  const generatedScriptsDir = join(paths.sitePackagesPath, 'bin');
  if (!existsSync(generatedScriptsDir)) return;

  const scriptsDir = join(paths.prefixRoot, options.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(scriptsDir, { recursive: true });
  for (const name of readdirSync(generatedScriptsDir)) {
    const source = join(generatedScriptsDir, name);
    if (!statSync(source).isFile()) continue;
    // Cross-target uv emits POSIX entrypoint scripts even for Windows. Only
    // native executables from wheel .data/scripts belong in the Windows image;
    // the runtime itself is launched with `python -m`.
    if (options.platform === 'win32' && !name.toLowerCase().endsWith('.exe')) continue;

    const destination = join(scriptsDir, name);
    const contents = readFileSync(source);
    if (options.platform !== 'win32' && contents.subarray(0, 2).toString() === '#!') {
      const newline = contents.indexOf(0x0a);
      const body = newline >= 0 ? contents.subarray(newline) : Buffer.from('\n');
      writeFileSync(destination, Buffer.concat([Buffer.from('#!/usr/bin/env python3'), body]));
    } else {
      copyFileSync(source, destination);
    }
    chmodSync(destination, statSync(source).mode & 0o777);
  }
  rmSync(generatedScriptsDir, { recursive: true, force: true });
}

function offlineBundleSpawnEnv(env = process.env) {
  const result = {
    ...env,
    // macOS bsdtar otherwise serializes extended attributes as AppleDouble
    // `._*` files. Python tooling can mistake those binary metadata files for
    // modules (Alembic will try to import `._<migration>.py`).
    COPYFILE_DISABLE: '1',
    // The runtime constraints are the whole dependency set. Run from inside
    // the repo, uv would also apply the root pyproject's
    // constraint-dependencies (its MCP servers' `mcp<2`) to them.
    UV_NO_CONFIG: '1',
    UV_NO_PROGRESS: '1',
    UV_INDEX_STRATEGY: env.UV_INDEX_STRATEGY || 'first-index',
    UV_PYTHON_DOWNLOADS: 'never',
  };
  for (const key of [
    'PIP_INDEX_URL',
    'PIP_EXTRA_INDEX_URL',
    'UV_DEFAULT_INDEX',
    'UV_EXTRA_INDEX_URL',
    'UV_FIND_LINKS',
    'UV_INDEX',
    'UV_INDEX_URL',
  ]) {
    delete result[key];
  }
  return result;
}

async function installOfflineRuntimeDependencies(uvArgs, env, deps = {}) {
  const retryDelaysMs = deps.retryDelaysMs ?? OFFLINE_RUNTIME_INSTALL_RETRY_DELAYS_MS;
  const runCommand = deps.runCommand || run;
  const wait = deps.sleep || sleep;
  const warn = deps.warn || console.warn;
  const refreshedUvArgs = uvArgs.includes('--refresh')
    ? uvArgs
    : [...uvArgs.slice(0, 2), '--refresh', ...uvArgs.slice(2)];

  for (let attempt = 0; ; attempt += 1) {
    try {
      await runCommand('uv', attempt === 0 ? uvArgs : refreshedUvArgs, { env });
      return;
    } catch (error) {
      if (attempt >= retryDelaysMs.length) throw error;
      const delayMs = retryDelaysMs[attempt];
      warn(
        `[runtime-pyapp] uv dependency install failed (attempt ${attempt + 1}/${retryDelaysMs.length + 1}); `
        + `refreshing managed indexes and retrying in ${delayMs}ms`,
      );
      await wait(delayMs);
    }
  }
}

// Compiles the image's Python tree (stdlib and site-packages) to bytecode.
// Without it, the first launch of every release compiles ~5,000 modules on the
// startup path: 2.7x the work of an import that finds bytecode. Hash-based
// bytecode holds however the install's files are timestamped. The stdlib's is
// unchecked (it never changes); site-packages' is checked against its source,
// because packages installed later (self pip) leave the shipped bytecode stale.
const OFFLINE_RUNTIME_BYTECODE_SCRIPT = String.raw`import compileall
import os
import py_compile
import re
import sys


def main(root, expected):
    actual = "%d.%d" % sys.version_info[:2]
    if actual != expected:
        sys.exit(f"bytecode compiler is Python {actual}; the runtime image needs {expected}")
    site_packages = os.path.join(root, "site-packages")
    # Test suites are never imported at runtime; leaving them uncompiled keeps
    # the image smaller.
    tests = re.compile(re.escape(root) + r"[\\/](?:.*[\\/])?tests?[\\/]")
    stdlib = re.compile(tests.pattern + "|" + re.escape(site_packages) + r"(?:[\\/]|$)")
    # Replace timestamp bytecode the image's own interpreter wrote for the
    # stdlib modules it imported while starting this script (force=True).
    # The stdlib never changes, so its bytecode is not checked against source.
    ok = compileall.compile_dir(
        root,
        force=True,
        quiet=1,
        workers=0,
        rx=stdlib,
        stripdir=root,
        invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH,
    )
    # site-packages is writable (self pip, lazy installs) and uv writes no
    # bytecode, so an upgraded package would otherwise keep running its old
    # shipped bytecode. Checked-hash bytecode compares itself with the source
    # on import and falls back to compiling when they differ.
    ok = compileall.compile_dir(
        site_packages,
        force=True,
        quiet=1,
        workers=0,
        rx=tests,
        stripdir=root,
        invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH,
    ) and ok
    if not ok:
        print("[runtime-pyapp] some modules did not compile; they compile on first import instead", file=sys.stderr)


# Spawned compile workers re-import this script; only the parent compiles.
if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
`;

// Bytecode is the same on every OS for one Python minor version, so a cross
// build compiles with any build-host Python of that version. A native build
// uses the image's own interpreter.
/**
 * The mirrored managed Python for this host, when it is the image's version.
 * Builds never download Pythons from public sources, and CI hosts carry none
 * of their own, so this is the same mirror and version the image comes from.
 */
function hostManagedPythonUrl(options, pythonVersion, hostPlatformKey, deps = {}) {
  const spec = (deps.readPrereqSpec || readPrereqSpec)('python');
  if (!spec?.version || !options.artifactBaseUrl) return null;
  if (pythonMajorMinor(spec.version) !== pythonVersion) return null;
  if (!platformIsLocked(spec, hostPlatformKey)) return null;
  // managedPrereqUrl throws on a missing tag; the caller's message says what to do.
  if (!spec.tag) return null;
  return managedPrereqUrl({
    artifactBaseUrl: options.artifactBaseUrl,
    name: 'python',
    version: spec.version,
    platformKey: hostPlatformKey,
    tag: spec.tag,
  });
}

// A cross build cannot run the image's own interpreter. Bytecode depends only
// on the Python minor version, so any same-version host Python compiles it: one
// uv already knows, else the host's mirrored managed Python, fetched once.
async function resolveOfflineRuntimeBytecodePython(options, paths, deps = {}) {
  const hostPlatformKey = deps.hostPlatformKey ?? runtimePlatformKey();
  if (options.platformKey === hostPlatformKey) return paths.pythonPath;
  const env = offlineBundleSpawnEnv(options.env || process.env);
  const result = (deps.spawnSync || spawnSync)(
    'uv',
    ['python', 'find', '--no-project', paths.pythonVersion],
    { encoding: 'utf8', env },
  );
  const found = result.status === 0 ? String(result.stdout || '').trim() : '';
  if (found) return found;

  const url = hostManagedPythonUrl(options, paths.pythonVersion, hostPlatformKey, deps);
  const haveTar = (deps.commandExists || commandExists)('tar');
  // The mirrored Python is a tar.gz that unpacks under python/ (see
  // applyManagedPrereqDefaults); anything else needs a different unpack.
  const unpackable = (deps.resolveArchiveType || resolvePrereqArchiveType)('python', hostPlatformKey) === 'tar.gz';
  if (!url || !haveTar || !unpackable) {
    throw new Error(
      `Building the ${options.platformKey} runtime image here needs Python ${paths.pythonVersion} `
      + `on this host to precompile its bytecode. Install it with: uv python install ${paths.pythonVersion}, `
      + 'or set ARTIFACT_BASE_URL so the build can fetch the mirrored host Python'
      + `${url && (!haveTar || !unpackable) ? ' (that needs tar and a tar.gz Python archive for this host)' : ''}.`,
    );
  }
  const root = join(options.workDir, 'bytecode-host-python');
  rmSync(root, { recursive: true, force: true });
  const archive = await (deps.downloadArchive || downloadDistributionArchive)(url, join(root, 'archive'));
  await (deps.runCommand || run)('tar', ['-xzf', archive, '-C', root], { env });
  // Managed archives unpack under python/ (see applyManagedPrereqDefaults).
  const [platform] = hostPlatformKey.split('-');
  const python = join(root, 'python', defaultDistributionPythonPath({ platform }));
  if (!(deps.existsSync || existsSync)(python)) {
    throw new Error(`Mirrored host Python ${url} has no interpreter at ${python}`);
  }
  return python;
}

async function compileOfflineRuntimeBytecode(python, paths, { workDir, env }, deps = {}) {
  const runCommand = deps.runCommand || run;
  const scriptPath = join(workDir, 'compile-runtime-bytecode.py');
  writeFileSync(scriptPath, OFFLINE_RUNTIME_BYTECODE_SCRIPT);
  // Isolated: a PYTHONPYCACHEPREFIX in the build environment would otherwise
  // write the bytecode outside the image. -B keeps the interpreter's own
  // imports from writing any before the compile does.
  await runCommand(python, ['-I', '-B', scriptPath, dirname(paths.sitePackagesPath), paths.pythonVersion], { env });
}

// Windows Defender scans a .pyc file on every open, cached or not, and an
// import opens ~3,500 of them. Modules served from one zip archive skip that,
// and the install has ~10,000 fewer files to unpack. Only packages that behave
// the same from a zip move; the script below keeps the rest on disk and logs
// why for each.
const OFFLINE_RUNTIME_PACKAGE_ARCHIVE = 'psh-packages.zip';
// The runtime's own packages find their data files through __file__.
// psh_runtime is spawned with `python -m psh_runtime._worker`; it would work from
// the archive, but it is the runtime's own code and ships with local_runtime.
//
// safecmd is held because local_runtime loads its bashxtract.py by file path
// (importlib.util.spec_from_file_location on distribution.locate_file(...)),
// which does not exist inside an archive; archiving it denied every read-only
// execute on Windows. Any other package the runtime locates that way belongs
// here too: a release test scans local_runtime for such lookups.
const OFFLINE_RUNTIME_UNARCHIVED_PACKAGES = Object.freeze(['local_runtime', 'safecmd', 'psh_runtime', 'psh_sdk']);
const OFFLINE_RUNTIME_PACKAGE_ARCHIVE_SCRIPT = String.raw`import ast
import csv
import json
import marshal
import os
import re
import shutil
import subprocess
import sys
import tempfile
import types
import zipfile

# Besides modules, an archived package may carry type stubs, documentation
# and JSON/YAML data files its code never names. Any other file is a native
# extension or data it may read through __file__, and must stay a real file.
STUBS = (".pyi", "py.typed")
DOCS = re.compile(r"(?i)^(?:readme|licen[cs]e|copying|notice|authors)(?:\.\w+)?$|\.(?:md|rst)$|^\.(?:git)?keep$")
DATA = re.compile(r"(?i)\.(?:json|ya?ml)$")
# Import hooks (beartype's claw) only see modules loaded from files.
IMPORT_HOOK = re.compile(r"\bsys\.path_hooks\b|\bbeartype\.claw\b")
# Legacy namespace packages look for their other parts in sys.path directories.
LEGACY_NAMESPACE = re.compile(r"\bextend_path\b|\bdeclare_namespace\b")
# A package that finds its own data files by location may list or open them.
RESOURCE_API = re.compile(r"\b__file__\b|\bimportlib\.resources\b|\bimportlib_resources\b|\bpkgutil\.get_data\b|\bpkg_resources\b")


def string_literals(tree):
    """The string constants in a parsed source file, comments and docstrings aside."""
    docstrings = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            first = node.body[0] if node.body else None
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant):
                docstrings.add(id(first.value))
    return [
        n.value for n in ast.walk(tree)
        if isinstance(n, ast.Constant) and isinstance(n.value, str) and id(n) not in docstrings
    ]


def names_file(literals, name):
    # A path or file name is a short single-line string; longer text is prose.
    pattern = re.compile(r"(?<!\w)" + re.escape(name) + r"(?!\w)")
    return any(len(literal) <= 200 and "\n" not in literal and pattern.search(literal) for literal in literals)


def distributions(site_packages):
    """Map each top-level name to the distributions that install files in it."""
    owners = {}
    for info in os.listdir(site_packages):
        record = os.path.join(site_packages, info, "RECORD")
        if info.endswith(".dist-info") and os.path.isfile(record):
            with open(record, encoding="utf-8", newline="") as f:
                for row in csv.reader(f):
                    if row:
                        owners.setdefault(row[0].replace("\\", "/").split("/")[0], set()).add(info)
    return owners


# zipimport serves pkgutil.iter_modules / walk_packages, but not the file system
# calls: a package that lists a directory located through __file__ or __path__
# finds a zip file there and fails (NotADirectoryError) only at run time.
# Reads count too: open(__file__) or Path(__file__).parent.joinpath(x).read_text()
# fail the same way, because __file__ names a file inside the archive.
LISTING_CALLS = {"listdir", "scandir", "iterdir", "glob", "rglob", "iglob", "walk", "open", "read_text", "read_bytes"}
LOCATION_NAMES = {"__file__", "__path__"}


def lists_own_directory(tree):
    """The name of a call that lists a directory derived from __file__/__path__, or None."""
    tainted = set()

    def mentions(node):
        return any(
            (isinstance(n, ast.Name) and (n.id in LOCATION_NAMES or n.id in tainted))
            or (isinstance(n, ast.Attribute) and n.attr in LOCATION_NAMES)
            for n in ast.walk(node)
        )

    # Two passes follow a name through one level of reassignment (HERE = dirname(__file__)).
    for _ in range(2):
        for node in ast.walk(tree):
            if isinstance(node, ast.Assign) and mentions(node.value):
                for target in node.targets:
                    tainted.update(n.id for n in ast.walk(target) if isinstance(n, ast.Name))
            elif isinstance(node, ast.AnnAssign) and node.value is not None and mentions(node.value):
                tainted.update(n.id for n in ast.walk(node.target) if isinstance(n, ast.Name))
    # Code under an if __name__ == "__main__" guard runs from a file, never from the archive.
    script_only = set()
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.If)
            and isinstance(node.test, ast.Compare)
            and isinstance(node.test.left, ast.Name)
            and node.test.left.id == "__name__"
        ):
            script_only.update(id(n) for stmt in node.body for n in ast.walk(stmt))
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and id(node) not in script_only:
            func = node.func
            name = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", None)
            if name in LISTING_CALLS:
                parts = list(node.args) + [k.value for k in node.keywords]
                if isinstance(func, ast.Attribute):
                    parts.append(func.value)
                if any(mentions(part) for part in parts):
                    return name
    return None


def is_test_source(path):
    return any(part in ("test", "tests") for part in re.split(r"[\\/]", path))


def disk_reason(path):
    """Why the package at path must stay on disk, or None."""
    if os.path.isdir(path):
        if not os.path.isfile(os.path.join(path, "__init__.py")):
            return "namespace package"
        sources, files = [], []
        for dirpath, dirnames, filenames in os.walk(path):
            dirnames[:] = [d for d in dirnames if d != "__pycache__"]
            for name in filenames:
                if name.endswith(".py"):
                    sources.append(os.path.join(dirpath, name))
                elif DOCS.search(name) or DATA.search(name):
                    files.append(name)
                elif not name.endswith(STUBS):
                    return "has data or native file " + os.path.relpath(os.path.join(dirpath, name), path)
    else:
        sources, files = [path], []
    texts, trees = [], []
    for source in sources:
        with open(source, encoding="utf-8", errors="replace") as f:
            text = f.read()
        if IMPORT_HOOK.search(text):
            return "uses an import hook"
        if os.path.basename(source) == "__init__.py" and LEGACY_NAMESPACE.search(text):
            return "legacy namespace package"
        try:
            tree = ast.parse(text)
        except SyntaxError:
            # The build host's Python cannot read it, so none of the checks below can.
            return "source does not parse on the build host: " + os.path.basename(source)
        if not is_test_source(source):
            listing = lists_own_directory(tree)
            if listing:
                return "lists its own directory (%s in %s)" % (listing, os.path.basename(source))
        texts.append(text)
        trees.append(tree)
    if any(DATA.search(name) for name in files) and any(RESOURCE_API.search(text) for text in texts):
        return "has data files and finds resources by location"
    if files:
        literals = [literal for tree in trees for literal in string_literals(tree)]
        for name in files:
            if names_file(literals, name):
                return "its code names " + name
    return None


def entry(name, is_dir=False):
    # Fixed timestamps and modes keep the archive reproducible.
    info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
    info.external_attr = ((0o40755 << 16) | 0x10) if is_dir else (0o644 << 16)
    return info


def retag(code, filename):
    """The code object with every co_filename replaced."""
    consts = tuple(retag(c, filename) if isinstance(c, types.CodeType) else c for c in code.co_consts)
    return code.replace(co_filename=filename, co_consts=consts)


def zipped_pyc(pyc_bytes, filename):
    """Bytecode whose tracebacks name the file inside the archive.

    The image's bytecode is compiled with the install root stripped, which is
    right for files (importlib restores the real path) but zipimport never
    does, so archived modules would report a relative path that exists nowhere.
    """
    return pyc_bytes[:16] + marshal.dumps(retag(marshal.loads(pyc_bytes[16:]), filename))


# Imports the given modules in a child interpreter, so the same probe can run
# against the files on disk and against the archive. Returns {module name:
# None or "Type: message"}; each module is imported once, so the first failure
# is the one recorded.
PROBE = r"""
import importlib, importlib.abc, importlib.machinery, json, sys, types, warnings
warnings.simplefilter("ignore")
request = json.load(open(sys.argv[1]))
out, attempted = {}, []
# Every load Python starts is an audit event. When importing one module fails
# somewhere below it, the modules whose loads were started and never finished
# (not in sys.modules) are recorded as failed too, so a later import of one of
# them cannot succeed on a retry and erase the failure.
sys.addaudithook(lambda event, args: attempted.append(args[0]) if event == "import" else None)

if sys.platform != "win32" and request["native"]:
    # The image's Windows extension modules cannot load on this host. Stand-ins
    # that accept any use let the pure-Python code above them import, so the
    # same comparison can be made for packages like pydantic, openai and mcp.
    class _Any(type):
        def __getattr__(cls, name):
            if name.startswith("__") and name.endswith("__"):
                raise AttributeError(name)
            return _Any(name, (_AnyBase,), {})

        def __call__(cls, *args, **kwargs):
            return str.__new__(cls, args[0] if args and isinstance(args[0], str) else "")

        def __getitem__(cls, item):
            return cls

        def __iter__(cls):
            return iter(())

    # A str, so uses such as multidict.istr("Host").upper() keep working.
    class _AnyBase(str, metaclass=_Any):
        def __getattr__(self, name):
            if name.startswith("__") and name.endswith("__"):
                raise AttributeError(name)
            return _Any(name, (_AnyBase,), {})

        def __call__(self, *args, **kwargs):
            return self

    PROTOCOL = {"__path__", "__all__", "__file__", "__spec__", "__loader__", "__package__", "__cached__", "__wrapped__", "__dict__"}

    class _StubModule(types.ModuleType):
        def __getattr__(self, name):
            if name in PROTOCOL:
                raise AttributeError(name)
            if name == "__version__":
                # pydantic compares pydantic_core's version with its own pin.
                import importlib.metadata
                try:
                    return importlib.metadata.version(self.__name__.split(".")[0])
                except Exception:
                    return "0.0.0"
            if name.startswith("__") and name.endswith("__"):
                raise AttributeError(name)
            return _Any(name, (_AnyBase,), {})

    class _StubFinder(importlib.abc.MetaPathFinder, importlib.abc.Loader):
        names = set(request["native"])

        def find_spec(self, fullname, path=None, target=None):
            if fullname in self.names:
                return importlib.machinery.ModuleSpec(fullname, self)

        def create_module(self, spec):
            return _StubModule(spec.name)

        def exec_module(self, module):
            pass

    sys.meta_path.insert(0, _StubFinder())


def describe(exc):
    return "%s: %s" % (type(exc).__name__, str(exc).splitlines()[0][:160] if str(exc) else "")


for name in request["names"]:
    del attempted[:]
    try:
        importlib.import_module(name)
        out.setdefault(name, None)
    except BaseException as exc:
        out.setdefault(name, describe(exc))
        for started in set(attempted):
            if started not in sys.modules:
                out.setdefault(started, "failed while importing %s: %s" % (name, describe(exc)))
print(json.dumps(out))
"""
TEST_DIRS = {"test", "tests", "testing"}


def module_names(site_packages, top):
    """Every importable module under an archived top-level package, from its files.

    Read from the files, not from pkgutil.walk_packages, which skips directories
    without __init__.py and imports packages while it walks. Test suites and
    __main__ modules are never imported at run time.
    """
    path = os.path.join(site_packages, top if os.path.isdir(os.path.join(site_packages, top)) else top + ".py")
    if os.path.isfile(path):
        return [top]
    names = [top]
    for dirpath, dirnames, filenames in os.walk(path):
        dirnames[:] = sorted(d for d in dirnames if d != "__pycache__" and d not in TEST_DIRS)
        parts = [top, *os.path.relpath(dirpath, path).split(os.sep)] if dirpath != path else [top]
        for file in sorted(filenames):
            if not file.endswith(".py") or file == "__main__.py":
                continue
            module = parts if file == "__init__.py" else [*parts, file[:-3]]
            if all(part.isidentifier() for part in module):
                names.append(".".join(module))
    return sorted(set(names), key=lambda n: (n.count("."), n))


def native_modules(site_packages):
    """Dotted names of the extension modules the image ships in site-packages."""
    names = []
    for dirpath, dirnames, filenames in os.walk(site_packages):
        dirnames[:] = [d for d in dirnames if d != "__pycache__" and not d.endswith(".dist-info")]
        for file in filenames:
            if file.endswith(".pyd"):
                rel = os.path.relpath(os.path.join(dirpath, file), site_packages)
                names.append(".".join(rel.split(os.sep)[:-1] + [file.split(".")[0]]))
    return sorted(names)


class ProbeAborted(Exception):
    pass


def probe(site_packages, names, native, extra_path):
    """{module: None or error} for a child whose sys.path is extra_path + site_packages."""
    with tempfile.TemporaryDirectory() as tmp:
        names_file = os.path.join(tmp, "names.json")
        with open(names_file, "w") as f:
            json.dump({"names": names, "native": native}, f)
        code = "import sys; sys.path[:0] = %r\n%s" % ([*extra_path, site_packages], PROBE)
        # Importing runs the packages' import-time code on the build host: give it
        # no inherited environment (credentials, proxies, PYTHON*), a scratch HOME,
        # temp dir and working directory, and no bytecode writes into the image.
        # Network access is not blocked (that needs OS support).
        env = {name: tmp for name in ("HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "XDG_CACHE_HOME", "XDG_CONFIG_HOME")}
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        for name in ("SYSTEMROOT", "SystemRoot"):
            if name in os.environ:
                env[name] = os.environ[name]
        try:
            result = subprocess.run(
                [sys.executable, "-I", "-B", "-c", code, names_file],
                capture_output=True, text=True, timeout=900, env=env, cwd=tmp,
            )
        except subprocess.TimeoutExpired:
            raise ProbeAborted("did not finish in 15 minutes")
    if result.returncode != 0:
        raise ProbeAborted((result.stderr.strip().splitlines() or ["exit %d" % result.returncode])[-1][:160])
    return json.loads(result.stdout.strip().splitlines()[-1])


def check_archive(site_packages, archive, top_names, names, native, baseline, problems):
    """Probe the archive and compare it with the baseline; append failures to problems."""
    verified, modules, inconclusive = 0, 0, {}
    for top in top_names:
        if top not in baseline:
            continue
        before = baseline[top]
        try:
            after = probe(site_packages, names[top], native, [archive])
        except ProbeAborted as exc:
            problems.append("%s: the probe aborted while importing from the archive (%s)" % (top, exc))
            continue
        if before.get(top) is not None:
            inconclusive[top] = before[top]
            continue
        broken = [
            "%s (%s)" % (name, "missing" if name not in after else after[name])
            for name, error in sorted(before.items())
            if error is None and after.get(name, "missing") is not None
        ]
        modules += sum(1 for error in before.values() if error is None)
        if broken:
            problems.append("%s imports from files but not from the archive: %s" % (top, "; ".join(broken[:4])))
        else:
            verified += 1
    return verified, modules, inconclusive


def main(site_packages, python_version, archive_name, unarchived):
    actual = "%d.%d" % sys.version_info[:2]
    if actual != python_version:
        sys.exit(f"archiving needs the compile interpreter, Python {python_version}; this is {actual}")
    # The bytecode this interpreter compiled is named by its own cache tag.
    pyc_suffix = ".%s.pyc" % sys.implementation.cache_tag
    unarchived = set(unarchived.split(","))
    owners = distributions(site_packages)
    pth_names = set()
    for name in os.listdir(site_packages):
        if name.endswith(".pth"):
            with open(os.path.join(site_packages, name), encoding="utf-8", errors="replace") as f:
                pth_names.update(re.findall(r"\w+", f.read()))

    candidates, held = [], {}
    for name in sorted(os.listdir(site_packages)):
        path = os.path.join(site_packages, name)
        if os.path.isdir(path):
            # Skips dist-info, .data and __pycache__ directories.
            if not name.isidentifier() or name == "__pycache__":
                continue
            module = name
        elif name.endswith(".py"):
            module = name[:-3]
        else:
            continue
        if module in unarchived:
            held[name] = "kept on disk by the build"
        elif module in pth_names:
            # A .pth file may import it before this archive is on sys.path.
            held[name] = "named by a .pth file"
        elif len(owners.get(name, ())) != 1:
            held[name] = "not installed by exactly one distribution"
        else:
            reason = disk_reason(path)
            if reason:
                held[name] = reason
            else:
                candidates.append(name)
    # A distribution moves whole or not at all, so its modules never look for
    # one another in the wrong place.
    held_distributions = set().union(*(owners.get(name, set()) for name in held))
    archived = []
    for name in candidates:
        if owners[name] & held_distributions:
            held[name] = "its distribution keeps other files on disk"
        else:
            archived.append(name)

    # What each archived package does from files, to compare with the archive.
    # A cross build runs this on the build host's interpreter, so a package
    # whose dependencies are native Windows modules fails here too; those
    # cannot be judged and are counted below.
    top_names = sorted(n[:-3] if n.endswith(".py") else n for n in archived)
    names = {top: module_names(site_packages, top) for top in top_names}
    native = native_modules(site_packages)
    problems = []
    baseline = {}
    for top in top_names:
        try:
            baseline[top] = probe(site_packages, names[top], native, [])
        except ProbeAborted as exc:
            problems.append("%s: the probe aborted while importing from files (%s)" % (top, exc))

    archive = os.path.join(site_packages, archive_name)
    members = 0
    # Stored, not deflated: the image is compressed as a whole. zipimport
    # before Python 3.13 cannot read ZIP64, so outgrowing 65,535 entries or
    # 4 GB fails the build instead of shipping an unreadable archive.
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_STORED, allowZip64=False) as z:
        for name in archived:
            path = os.path.join(site_packages, name)
            walk = os.walk(path) if os.path.isdir(path) else [(site_packages, [], [name])]
            for dirpath, dirnames, filenames in walk:
                dirnames[:] = sorted(d for d in dirnames if d != "__pycache__")
                prefix = os.path.relpath(dirpath, site_packages).replace(os.sep, "/")
                prefix = "" if prefix == "." else prefix + "/"
                if prefix:
                    # zipimport finds namespace subpackages only through
                    # directory entries.
                    z.writestr(entry(prefix, is_dir=True), b"")
                for file in sorted(filenames):
                    source = os.path.join(dirpath, file)
                    with open(source, "rb") as f:
                        z.writestr(entry(prefix + file), f.read())
                    members += 1
                    # zipimport reads bytecode beside its module (pkg/mod.pyc),
                    # never from __pycache__. The source stays for tracebacks
                    # and inspect.getsource.
                    pyc = os.path.join(dirpath, "__pycache__", file[:-3] + pyc_suffix)
                    if file.endswith(".py") and os.path.isfile(pyc):
                        with open(pyc, "rb") as f:
                            z.writestr(entry(prefix + file[:-3] + ".pyc"), zipped_pyc(f.read(), "site-packages/" + archive_name + "/" + prefix + file))
                        members += 1
    # Move the archived files aside (not away yet) so the archive can be probed
    # as the runtime will see it, then compared with the files' behaviour.
    staging = os.path.join(site_packages, ".archived-packages")
    os.makedirs(staging)

    def restore():
        """Undo the move and the archive, so a failed build leaves the tree as it found it."""
        for name in archived:
            staged = os.path.join(staging, name)
            if os.path.exists(staged):
                os.rename(staged, os.path.join(site_packages, name))
            staged_pyc = os.path.join(staging, name[:-3] + ".pyc") if name.endswith(".py") else None
            if staged_pyc and os.path.isfile(staged_pyc):
                os.rename(staged_pyc, os.path.join(site_packages, "__pycache__", name[:-3] + pyc_suffix))
        shutil.rmtree(staging, ignore_errors=True)
        if os.path.exists(archive):
            os.remove(archive)

    try:
        for name in archived:
            os.rename(os.path.join(site_packages, name), os.path.join(staging, name))
            if name.endswith(".py"):
                pyc = os.path.join(site_packages, "__pycache__", name[:-3] + pyc_suffix)
                if os.path.isfile(pyc):
                    os.rename(pyc, os.path.join(staging, name[:-3] + ".pyc"))
        verified, modules, inconclusive = check_archive(site_packages, archive, top_names, names, native, baseline, problems)
    except BaseException:
        restore()
        raise
    if problems:
        restore()
        sys.exit("archive self-check failed:\n  " + "\n  ".join(problems))
    shutil.rmtree(staging)
    # site appends the archive after site-packages, so a package installed
    # later (self pip) shadows its archived copy.
    with open(os.path.join(site_packages, os.path.splitext(archive_name)[0] + ".pth"), "w", encoding="utf-8") as f:
        f.write(archive_name + "\n")

    print(
        "[runtime-pyapp] archived %d packages (%d files, %.1f MB) in %s; %d stay on disk:"
        % (len(archived), members, os.path.getsize(archive) / 1e6, archive_name, len(held))
    )
    print(
        "[runtime-pyapp] archive self-check: %d packages (%d modules that import from files) import the same from the archive; "
        "%d packages could not be judged on this host (they fail from files too)" % (verified, modules, len(inconclusive))
    )
    for top, error in sorted(inconclusive.items()):
        print("  not judged: %s (%s)" % (top, error[:110]))
    for name, reason in sorted(held.items()):
        print("  %s: %s" % (name, reason))


if __name__ == "__main__":
    main(*sys.argv[1:])
`;

// The archive pays off where every .pyc open is scanned: Windows.
function shouldArchiveOfflineRuntimePackages(options) {
  return options.platform === 'win32';
}

// Parts of the Windows image nothing in the runtime imports or launches: Tk
// and the IDLE/turtle demos built on it (only tqdm.tk imports tkinter, and
// agent shells run the user's PATH, not this interpreter). About 1,500 files
// Defender would otherwise scan during unpack. include/ and libs/ stay for
// sdist builds in lazy installs, and pip for `self pip`.
const OFFLINE_RUNTIME_WINDOWS_UNUSED = Object.freeze([
  'tcl',
  join('Lib', 'tkinter'),
  join('Lib', 'idlelib'),
  join('Lib', 'turtledemo'),
  join('DLLs', '_tkinter.pyd'),
  join('DLLs', 'tcl86t.dll'),
  join('DLLs', 'tk86t.dll'),
]);

function trimOfflineRuntimeImage(options, paths) {
  if (options.platform !== 'win32') return [];
  const removed = [];
  for (const relative of OFFLINE_RUNTIME_WINDOWS_UNUSED) {
    const target = join(paths.prefixRoot, relative);
    if (!existsSync(target)) continue;
    rmSync(target, { recursive: true, force: true });
    removed.push(relative);
  }
  return removed;
}

async function archiveOfflineRuntimePackages(python, paths, { workDir, env }, deps = {}) {
  const runCommand = deps.runCommand || run;
  const scriptPath = join(workDir, 'archive-runtime-packages.py');
  writeFileSync(scriptPath, OFFLINE_RUNTIME_PACKAGE_ARCHIVE_SCRIPT);
  await runCommand(python, [
    '-I',
    '-B',
    scriptPath,
    paths.sitePackagesPath,
    paths.pythonVersion,
    OFFLINE_RUNTIME_PACKAGE_ARCHIVE,
    OFFLINE_RUNTIME_UNARCHIVED_PACKAGES.join(','),
  ], { env });
}

// What psh-runtime-image.json records about an image. Bytecode is shipped on
// every platform; the package archive only where shouldArchiveOfflineRuntimePackages.
function offlineRuntimeImageMetadata(options, paths, { constraintsSha256, projectWheelSha256, sourceDistributionSha256, packageArchive }) {
  return {
    schemaVersion: OFFLINE_RUNTIME_IMAGE_SCHEMA_VERSION,
    runtimeVersion: normalizeReleaseVersion(options.runtimeVersion),
    runtimePackageVersion: options.runtimeVersion,
    pythonVersion: paths.pythonVersion,
    platformKey: options.platformKey,
    constraintsSha256,
    projectWheelSha256,
    sourceDistributionSha256,
    bundledDependencyGroups: offlineRuntimeDependencyGroups(options),
    bytecode: 'stdlib-unchecked-hash+site-packages-checked-hash',
    packageArchive: packageArchive ? OFFLINE_RUNTIME_PACKAGE_ARCHIVE : null,
  };
}

async function prepareOfflineRuntimeDistribution(options, requirementsPath) {
  if (!options.offlineBundle) return options;

  const bundlePath = join(options.workDir, `offline-runtime-image-${options.platformKey}.tar.gz`);
  const constraintsSha256 = sha256(requirementsPath);
  const distributionPythonPath = options.distributionPythonPath || defaultDistributionPythonPath(options);
  const baseResult = {
    ...options,
    distributionEmbed: true,
    // Managed archives use a top-level `python/` directory. The completed
    // image is deliberately flattened so PyApp's install directory retains
    // its historical bin/ and Scripts/ command layout.
    distributionPathPrefix: '',
    distributionPythonPath,
    pyappDistributionPath: bundlePath,
    uvEnabled: false,
    uvSource: '',
    uvArtifactName: '',
    offlineRuntimeImage: {
      schemaVersion: OFFLINE_RUNTIME_IMAGE_SCHEMA_VERSION,
      bundledDependencyGroups: offlineRuntimeDependencyGroups(options),
      constraintsSha256,
    },
  };
  if (options.dryRun) return baseResult;

  const sourceArchive = options.pyappDistributionPath || options.distributionPath;
  if (!sourceArchive || !existsSync(sourceArchive)) {
    throw new Error('Offline runtime bundle requires a prefetched or local Python distribution archive.');
  }
  if (!commandExists('uv')) {
    throw new Error('uv not found. Install uv to assemble the offline runtime dependency image.');
  }
  if (!commandExists('tar')) {
    throw new Error('tar not found. A tar implementation is required to assemble the offline runtime image.');
  }

  const imageRoot = join(options.workDir, 'offline-runtime-image-root');
  rmSync(imageRoot, { recursive: true, force: true });
  mkdirSync(imageRoot, { recursive: true });
  try {
    await run('tar', ['-xzf', sourceArchive, '-C', imageRoot], {
      env: offlineBundleSpawnEnv(options.env || process.env),
    });
    const paths = offlineRuntimeImagePaths({ ...options, distributionPythonPath }, imageRoot);
    if (!existsSync(paths.pythonPath)) {
      throw new Error(`Offline runtime image has no interpreter at ${paths.pythonPath}`);
    }
    // Resolved before the long install so a missing host Python fails fast.
    const bytecodePython = await resolveOfflineRuntimeBytecodePython(options, paths);
    mkdirSync(paths.sitePackagesPath, { recursive: true });

    const uvArgs = [
      'pip',
      'install',
      // `--prefix` uses the build host's sysconfig scheme even with
      // `--python-platform`; a macOS cross-build would place Windows wheels in
      // lib/pythonX.Y instead of Lib/site-packages. An explicit target keeps
      // the completed image correct for every target OS.
      '--target',
      paths.sitePackagesPath,
      '--requirements',
      requirementsPath,
      '--python-version',
      paths.pythonVersion,
      '--python-platform',
      runtimeWheelPythonPlatform(options.platformKey),
      '--only-binary',
      ':all:',
      '--strict',
      '--no-python-downloads',
      '--index-strategy',
      'first-index',
      ...runtimeUvIndexArgs(options.indexUrl, options.extraIndexUrl),
      ...(options.findLinks || []).flatMap((dir) => ['--find-links', dir]),
      options.projectPath,
    ];
    await installOfflineRuntimeDependencies(
      uvArgs,
      offlineBundleSpawnEnv(options.env || process.env),
    );
    materializeOfflineRuntimeScripts(options, paths);
    // Trim first: there is no point compiling what is about to be deleted.
    const trimmed = trimOfflineRuntimeImage(options, paths);
    if (trimmed.length) console.log(`[runtime-pyapp] dropped unused image parts: ${trimmed.join(', ')}`);
    await compileOfflineRuntimeBytecode(bytecodePython, paths, {
      workDir: options.workDir,
      env: offlineBundleSpawnEnv(options.env || process.env),
    });
    const packageArchive = shouldArchiveOfflineRuntimePackages(options);
    if (packageArchive) {
      await archiveOfflineRuntimePackages(bytecodePython, paths, {
        workDir: options.workDir,
        env: offlineBundleSpawnEnv(options.env || process.env),
      });
    }

    const imageMetadata = offlineRuntimeImageMetadata(options, paths, {
      constraintsSha256,
      projectWheelSha256: sha256(options.projectPath),
      sourceDistributionSha256: sha256(sourceArchive),
      packageArchive,
    });
    writeFileSync(paths.metadataPath, `${JSON.stringify(imageMetadata, null, 2)}\n`);
    rmSync(bundlePath, { force: true });
    await run('tar', ['-czf', bundlePath, '-C', paths.prefixRoot, '.'], {
      env: offlineBundleSpawnEnv(options.env || process.env),
    });
    console.log(`[runtime-pyapp] assembled offline runtime image ${bundlePath}`);
    return {
      ...baseResult,
      offlineRuntimeImage: {
        ...baseResult.offlineRuntimeImage,
        archiveSha256: sha256(bundlePath),
        archiveSize: statSync(bundlePath).size,
        sourceDistributionSha256: imageMetadata.sourceDistributionSha256,
        projectWheelSha256: imageMetadata.projectWheelSha256,
      },
    };
  } finally {
    rmSync(imageRoot, { recursive: true, force: true });
  }
}

function buildPyAppEnv(options, requirementsPath) {
  const pipArgs = options.offlineBundle
    ? ['--no-index']
    : [
        '--only-binary',
        ':all:',
        '--index-url',
        options.indexUrl,
      ];
  if (!options.offlineBundle && options.extraIndexUrl && options.extraIndexUrl !== 'null') {
    pipArgs.push('--extra-index-url', options.extraIndexUrl);
  }
  const env = {
    ...(options.env || process.env),
    PYAPP_PROJECT_NAME: 'psh-local-runtime',
    PYAPP_PROJECT_VERSION: options.runtimeVersion,
    PYAPP_PROJECT_DEPENDENCY_FILE: options.offlineBundle ? '' : requirementsPath,
    PYAPP_EXEC_MODULE: 'local_runtime',
    PYAPP_PYTHON_VERSION: options.pythonVersion,
    PYAPP_PIP_EXTRA_ARGS: pipArgs.join(' '),
    PYAPP_PASS_LOCATION: 'true',
    PYAPP_EXPOSE_METADATA: 'true',
    PYAPP_EXPOSE_PYTHON_PATH: 'true',
    PYAPP_EXPOSE_PIP: 'true',
  };
  if (options.projectPath && !options.offlineBundle) env.PYAPP_PROJECT_PATH = options.projectPath;
  const pyappDistributionPath = options.pyappDistributionPath || options.distributionPath;
  if (pyappDistributionPath) {
    env.PYAPP_DISTRIBUTION_PATH = pyappDistributionPath;
    env.PYAPP_DISTRIBUTION_PYTHON_PATH = options.distributionPythonPath
      || env.PYAPP_DISTRIBUTION_PYTHON_PATH
      || defaultDistributionPythonPath(options);
  } else if (options.distributionSource) {
    env.PYAPP_DISTRIBUTION_SOURCE = options.distributionSource;
  }
  if (options.distributionPathPrefix) env.PYAPP_DISTRIBUTION_PATH_PREFIX = options.distributionPathPrefix;
  if (options.distributionEmbed || pyappDistributionPath) env.PYAPP_DISTRIBUTION_EMBED = 'true';
  if (options.offlineBundle) {
    env.PYAPP_FULL_ISOLATION = 'true';
    env.PYAPP_SKIP_INSTALL = 'true';
  }
  if (options.uvEnabled) env.PYAPP_UV_ENABLED = 'true';
  if (options.uvSource) env.PYAPP_UV_SOURCE = options.uvSource;
  if (options.uvArtifactName) env.PYAPP__UV_ARTIFACT_NAME = options.uvArtifactName;
  return env;
}

function displayCommand(command, args) {
  return [command, ...args].map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(' ');
}

function run(command, args, options = {}) {
  console.log(`[runtime-pyapp] ${displayCommand(command, args)}`);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd || ROOT,
      env: options.env || process.env,
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${command} failed with ${signal || `exit ${code}`}`));
    });
  });
}

// True when this build's output executable is a Windows .exe, keyed off the
// target triple (not the host) so cross builds from macOS resolve pyapp.exe.
function buildProducesWindowsExe(options) {
  return options.target ? isWindowsTriple(options.target) : process.platform === 'win32';
}

function pyappBinaryPath(options) {
  const exe = buildProducesWindowsExe(options) ? 'pyapp.exe' : 'pyapp';
  if (options.pyappSourceDir) {
    const targetRoot = options.cargoTargetDir || join(options.pyappSourceDir, 'target');
    const candidates = options.target
      ? cargoTargetOutputDirNames(options.target).map((targetDir) => join(targetRoot, targetDir, 'release', exe))
      : [join(targetRoot, 'release', exe)];
    return candidates.find((candidate) => existsSync(candidate)) || candidates[0];
  }
  return join(options.cargoRoot, 'bin', exe);
}

// Resolve the cargo subcommand for a source build: zig-link Linux/Windows when
// cross-compiling (the no-Docker matrix), native cargo build otherwise.
function resolveCargoSubcommand(options) {
  const auto = needsZig(options.target);
  const useZig = options.zig === null || options.zig === undefined ? auto : options.zig;
  return useZig ? 'zigbuild' : 'build';
}

// Existence check: a command is "available" if it is found on PATH (ENOENT not
// raised), regardless of the probe's exit code.
function commandExists(command, probeArgs = ['--version']) {
  return !spawnSync(command, probeArgs, { stdio: 'ignore' }).error;
}

function signDarwinExecutableIfNeeded(executablePath, options) {
  if (options.platform !== 'darwin') return;
  const result = spawnSync('codesign', ['--force', '--sign', '-', executablePath], {
    cwd: ROOT,
    env: options.env || process.env,
    stdio: 'inherit',
  });
  if (result.error) {
    throw new Error(`codesign failed for ${executablePath}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`codesign failed for ${executablePath} with exit ${result.status}`);
  }
}

// Fail early — before a long cargo build — with actionable install guidance when
// the cross toolchain is missing. This is the CI/operator-facing toolchain gate.
function assertBuildToolchain(options) {
  if (!commandExists('cargo')) {
    throw new Error('cargo not found. Install Rust via rustup (https://rustup.rs) to build the PyApp launcher.');
  }
  if (resolveCargoSubcommand(options) === 'zigbuild' && !(commandExists('zig', ['version']) && commandExists('cargo-zigbuild'))) {
    const rustupTarget = rustupTargetForCargoTarget(options.target);
    throw new Error(
      `Cross-building ${options.target || '<target>'} needs zig + cargo-zigbuild. `
      + 'Install with: brew install zig (or https://ziglang.org) and `cargo install cargo-zigbuild`, '
      + `then \`rustup target add ${rustupTarget}\`.`,
    );
  }
}

async function buildPyApp(options, env) {
  if (options.pyappSourceDir) {
    const subcommand = resolveCargoSubcommand(options);
    if (!options.dryRun) assertBuildToolchain(options);
    const args = [subcommand, '--release'];
    if (options.target) args.push('--target', options.target);
    if (options.dryRun) {
      console.log(`[runtime-pyapp] dry-run: ${displayCommand('cargo', args)}`);
      return;
    }
    await run('cargo', args, {
      cwd: options.pyappSourceDir,
      env: options.cargoTargetDir ? { ...env, CARGO_TARGET_DIR: options.cargoTargetDir } : env,
    });
    return;
  }

  const args = ['install', 'pyapp', '--force', '--root', options.cargoRoot];
  if (options.pyappVersion) args.push('--version', options.pyappVersion);
  if (options.dryRun) {
    console.log(`[runtime-pyapp] dry-run: ${displayCommand('cargo', args)}`);
    return;
  }
  assertBuildToolchain(options);
  await run('cargo', args, { cwd: ROOT, env });
}

function sharedInstallModel(options) {
  if (options.offlineBundle) {
    return {
      project: 'psh-local-runtime',
      source: 'embedded-runtime-image',
      dependencyFile: null,
      indexUrl: null,
      extraIndexUrl: null,
      pythonVersion: options.pythonVersion,
      offline: true,
      bundledDependencyGroups: offlineRuntimeDependencyGroups(options),
      constraintsSha256: options.offlineRuntimeImage?.constraintsSha256 || null,
    };
  }
  return {
    project: 'psh-local-runtime',
    source: options.projectPath ? 'embedded-wheel' : 'index',
    dependencyFile: 'runtime-requirements.txt',
    indexUrl: options.indexUrl,
    extraIndexUrl: options.extraIndexUrl && options.extraIndexUrl !== 'null' ? options.extraIndexUrl : null,
    pythonVersion: options.pythonVersion,
  };
}

function installModelsEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function rootInstallModelForPlatforms(platforms, fallback) {
  const platformModels = Object.values(platforms || {})
    .map((entry) => entry?.installModel?.project)
    .filter((model) => model && typeof model === 'object' && !Array.isArray(model));
  if (platformModels.length === 0) return fallback;
  const [first] = platformModels;
  if (platformModels.every((model) => installModelsEqual(model, first))) return first;
  return {
    project: 'psh-local-runtime',
    source: fallback.source || 'index',
    dependencyFile: 'runtime-requirements.txt',
    pythonVersion: fallback.pythonVersion,
    perPlatform: true,
  };
}

function platformInstallModel(options) {
  if (options.offlineBundle) {
    return {
      offline: true,
      bundledDependencyGroups: offlineRuntimeDependencyGroups(options),
      project: sharedInstallModel(options),
      distribution: {
        kind: 'embedded-runtime-image',
        pathPrefix: options.distributionPathPrefix || null,
        archiveSha256: options.offlineRuntimeImage?.archiveSha256 || null,
        archiveSize: options.offlineRuntimeImage?.archiveSize || null,
        sourceDistributionSha256: options.offlineRuntimeImage?.sourceDistributionSha256 || null,
        managedPrereq: options.managedPrereqs?.python || null,
      },
      uv: { enabled: false },
    };
  }
  return {
    project: sharedInstallModel(options),
    distribution: options.prefetchedDistributionFromSource && options.distributionSource
      ? {
          kind: 'embedded-remote',
          source: options.distributionSource,
          pathPrefix: options.distributionPathPrefix || null,
          managedPrereq: options.managedPrereqs?.python || null,
        }
      : options.distributionPath
      ? { kind: 'embedded-local', path: options.distributionPath, pathPrefix: options.distributionPathPrefix || null }
      : options.distributionSource
        ? {
            kind: options.distributionEmbed ? 'embedded-remote' : 'remote',
            source: options.distributionSource,
            pathPrefix: options.distributionPathPrefix || null,
            managedPrereq: options.managedPrereqs?.python || null,
          }
        : { kind: 'pyapp-default' },
    uv: options.uvEnabled
      ? {
          enabled: true,
          source: options.uvSource || null,
          artifactName: options.uvArtifactName || null,
          managedPrereq: options.managedPrereqs?.uv || null,
        }
      : { enabled: false },
  };
}

function manifestEntryFor(options, executablePath, baseDir) {
  const relativePath = relative(baseDir, executablePath);
  const stat = statSync(executablePath);
  return {
    path: relativePath,
    sha256: sha256(executablePath),
    size: stat.size,
    installModel: platformInstallModel(options),
  };
}

function writeManifest(options, executablePath) {
  const manifest = {
    schemaVersion: 1,
    builder: 'pyapp',
    runtimeVersion: normalizeReleaseVersion(options.runtimeVersion),
    runtimePackageVersion: options.runtimeVersion,
    packageVersion: normalizeReleaseVersion(options.packageVersion),
    installModel: sharedInstallModel(options),
    platforms: {
      [options.platformKey]: manifestEntryFor(options, executablePath, options.outputRoot),
    },
  };
  writeFileSync(join(options.outputRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

function readExistingManifest(path) {
  try {
    const parsed = readJson(path);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // Missing or invalid manifests are replaced with a clean one.
  }
  return {};
}

function cleanRuntimeBinDir(packageDir) {
  const runtimeBinDir = join(packageDir, 'runtime-bin');
  if (!existsSync(runtimeBinDir)) return;
  for (const entry of readdirSync(runtimeBinDir)) {
    if (entry === 'README.md') continue;
    rmSync(join(runtimeBinDir, entry), { recursive: true, force: true });
  }
}

function writePackageManifest(options, packageDir, executablePath) {
  const runtimeBinDir = join(packageDir, 'runtime-bin');
  const manifestPath = join(runtimeBinDir, 'manifest.json');
  const manifest = readExistingManifest(manifestPath);
  manifest.schemaVersion = 1;
  manifest.builder = 'pyapp';
  manifest.runtimeVersion = normalizeReleaseVersion(options.runtimeVersion);
  manifest.runtimePackageVersion = options.runtimeVersion;
  manifest.packageVersion = normalizeReleaseVersion(readPackageVersion(packageDir));
  const platforms = {
    ...(manifest.platforms && typeof manifest.platforms === 'object' && !Array.isArray(manifest.platforms)
      ? manifest.platforms
      : {}),
    [options.platformKey]: manifestEntryFor(options, executablePath, runtimeBinDir),
  };
  manifest.installModel = rootInstallModelForPlatforms(platforms, sharedInstallModel(options));
  manifest.platforms = platforms;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function copyLauncherToOutput(sourcePath, options) {
  const platformDir = join(options.outputRoot, options.platformKey);
  mkdirSync(platformDir, { recursive: true });
  const executablePath = join(platformDir, options.executableName);
  copyFileSync(sourcePath, executablePath);
  if (options.platform !== 'win32') chmodSync(executablePath, 0o755);
  signDarwinExecutableIfNeeded(executablePath, options);
  return executablePath;
}

function stageIntoPackage(executablePath, packageDir, options) {
  const runtimeBinDir = join(packageDir, 'runtime-bin');
  const platformDir = join(runtimeBinDir, options.platformKey);
  mkdirSync(platformDir, { recursive: true });
  const destination = join(platformDir, options.executableName);
  copyFileSync(executablePath, destination);
  if (options.platform !== 'win32') chmodSync(destination, 0o755);
  signDarwinExecutableIfNeeded(destination, options);
  writePackageManifest(options, packageDir, destination);
  return destination;
}

export async function stageRuntimePyapp(rawOptions = {}) {
  const defaults = parseArgs([]);
  const normalizedRawOptions = {
    ...defaults,
    ...rawOptions,
    packageDirs: rawOptions.packageDirs ?? defaults.packageDirs,
  };
  if (normalizedRawOptions.offlineBundle === null || normalizedRawOptions.offlineBundle === undefined) {
    normalizedRawOptions.offlineBundle = !normalizedRawOptions.inputBinary;
  }
  const env = normalizedRawOptions.env || process.env;
  const variant = readVariant(env);
  const platform = normalizedRawOptions.platform || process.platform;
  const arch = normalizedRawOptions.arch || process.arch;
  const platformKey = normalizedRawOptions.platformKey || runtimePlatformKey(platform, arch);
  // Cross builds (or forced --zig) auto-resolve their rust target so a single
  // host can produce the whole matrix via cargo-zigbuild without Docker. Pure
  // host-native builds keep target unset while still using the prepared source
  // checkout so the embedded-wheel constraint patch is present.
  if (!normalizedRawOptions.target) {
    const hostPlatformKey = runtimePlatformKey(process.platform, process.arch);
    if (shouldResolveRustTargetForBuild(platformKey, hostPlatformKey, normalizedRawOptions.zig)) {
      normalizedRawOptions.target = cargoTargetForPlatformKey(platformKey);
    }
  }
  const withManagedDefaults = applyManagedPrereqDefaults(normalizedRawOptions, platformKey);
  // Fail fast on a misnamed uv artifact before downloading/preparing source.
  assertUvSourceMatchesUpstreamName(withManagedDefaults);
  const withSourceDefaults = await preparePyappSourceDefault(withManagedDefaults);
  const command = withSourceDefaults.command || variant.runtimeCommand || env.PSH_RUNTIME_COMMAND || 'psh-local-runtime';
  const executableName = runtimeExecutableName(command, platform);
  const outputRoot = resolve(withSourceDefaults.outputDir || join(PATHS.generated, platformKey));
  const workDir = withSourceDefaults.workDir ? resolve(withSourceDefaults.workDir) : join(outputRoot, 'work');
  const cargoRoot = withSourceDefaults.cargoRoot ? resolve(withSourceDefaults.cargoRoot) : join(workDir, 'cargo-root');
  const packageDirs = withSourceDefaults.packageDirs && withSourceDefaults.packageDirs.length > 0
    ? withSourceDefaults.packageDirs.map((dir) => resolve(dir))
    : DEFAULT_PACKAGE_DIRS;
  const runtimeVersion = withManagedDefaults.runtimeVersion || pyprojectVersion();
  const options = {
    ...withSourceDefaults,
    env,
    command,
    executableName,
    platform,
    arch,
    platformKey,
    outputRoot,
    workDir,
    cargoRoot,
    runtimeVersion,
    packageVersion: withManagedDefaults.packageVersion || readPackageVersion(PATHS.runtimeBindings),
    projectPath: resolveRuntimeProjectPath({ ...withSourceDefaults, runtimeVersion }),
  };

  assertRuntimeInputs(options);
  assertNoPublicRuntimeDownloads(options);
  if (!options.preserveOutput) rmSync(outputRoot, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  const requirementsPath = copyConstraintsToRequirements(options);
  const prefetchedOptions = await prefetchRemoteDistributionForBuild(options);
  const buildOptions = await prepareOfflineRuntimeDistribution(prefetchedOptions, requirementsPath);
  const buildEnv = buildPyAppEnv(buildOptions, requirementsPath);
  if (buildOptions.emitEnv || buildOptions.dryRun) {
    const keys = Object.keys(buildEnv).filter((key) => key.startsWith('PYAPP_')).sort();
    for (const key of keys) console.log(`[runtime-pyapp] env ${key}=${buildEnv[key]}`);
  }

  if (buildOptions.dryRun) {
    if (buildOptions.inputBinary) {
      console.log(`[runtime-pyapp] dry-run: copy ${buildOptions.inputBinary} -> ${join(outputRoot, platformKey, executableName)}`);
    } else {
      await buildPyApp(buildOptions, buildEnv);
    }
    return {
      binaryPath: join(outputRoot, platformKey, executableName),
      platformKey,
      executableName,
      runtimeVersion: normalizeReleaseVersion(buildOptions.runtimeVersion),
      packaged: [],
    };
  }

  let sourceBinary;
  if (buildOptions.inputBinary) {
    sourceBinary = resolve(buildOptions.inputBinary);
  } else {
    await buildPyApp(buildOptions, buildEnv);
    sourceBinary = pyappBinaryPath(buildOptions);
  }
  if (!existsSync(sourceBinary)) throw new Error(`PyApp build did not produce binary: ${sourceBinary}`);

  const executablePath = copyLauncherToOutput(sourceBinary, buildOptions);
  writeManifest(buildOptions, executablePath);

  const packaged = [];
  if (!buildOptions.skipPackageCopy) {
    if (!buildOptions.preservePackageRuntimeBin) {
      for (const packageDir of packageDirs) cleanRuntimeBinDir(packageDir);
    }
    for (const packageDir of packageDirs) {
      packaged.push(stageIntoPackage(executablePath, packageDir, buildOptions));
    }
  }

  return {
    binaryPath: executablePath,
    platformKey,
    executableName,
    runtimeVersion: normalizeReleaseVersion(options.runtimeVersion),
    packaged,
  };
}

async function main(argv = process.argv.slice(2)) {
  loadInfraEnv();
  const rawOptions = parseArgs(argv);
  if (rawOptions.help) {
    console.log(usage());
    return;
  }
  const result = await stageRuntimePyapp(rawOptions);
  console.log(`[runtime-pyapp] built ${result.executableName} (${result.platformKey}) runtime=${result.runtimeVersion}`);
  console.log(`[runtime-pyapp] output ${result.binaryPath}`);
  for (const path of result.packaged) {
    console.log(`[runtime-pyapp] packaged ${path}`);
  }
}

// Compare against pathToFileURL, not `file://${process.argv[1]}`: the latter is a
// raw concatenation, while `import.meta.url` percent-encodes special characters.
// In a worktree path containing a space (e.g. ".../psh · Create a branch ...")
// the two never match, so main() silently never ran and the build exited 0
// having produced nothing — no error, no manifest, no output.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`[runtime-pyapp] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

export {
  archiveOfflineRuntimePackages,
  buildPyAppEnv,
  cargoTargetForPlatformKey,
  compileOfflineRuntimeBytecode,
  copyConstraintsToRequirements,
  installOfflineRuntimeDependencies,
  needsZig,
  materializeOfflineRuntimeScripts,
  offlineBundleSpawnEnv,
  offlineRuntimeImageMetadata,
  offlineRuntimeImagePaths,
  parseArgs,
  patchPyappSource,
  platformInstallModel,
  prepareOfflineRuntimeDistribution,
  prefetchRemoteDistributionForBuild,
  resolveCargoSubcommand,
  resolveOfflineRuntimeBytecodePython,
  runtimePlatformKey,
  shouldArchiveOfflineRuntimePackages,
  trimOfflineRuntimeImage,
  OFFLINE_RUNTIME_UNARCHIVED_PACKAGES,
  runtimeExecutableName,
  shouldResolveRustTargetForBuild,
};
