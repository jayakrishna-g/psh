#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, copyFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import {
  UPDATE_METADATA_FILE_PATTERN,
  isPrereleaseVersion,
  normalizeReleaseChannel,
  toPep440Version,
  usesPrereleaseVersions,
  vscodeExtensionMetadataForChannel,
  vscodeVsixFilename,
} from './resolve-release-versions.mjs';
import { verifyPierreThemeBundle } from './verify-pierre-theme-bundle.mjs';
import { assertFastMcpPackageAlignment } from './runtime-constraints.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// The release workspaces live at the repository root.
const REPO_ROOT = ROOT;
const require = createRequire(import.meta.url);
const PATHS = {
  artifacts: join(ROOT, 'artifacts'),
  generatedBootstrap: join(ROOT, '.generated', 'runtime-bootstrap'),
  generatedRuntimeBinary: join(ROOT, '.generated', 'runtime-binary'),
  generatedDesktopPack: join(ROOT, '.generated', 'desktop-pack'),
  variantProd: join(ROOT, 'config', 'variant.prod.json'),
  variantBeta: join(ROOT, 'config', 'variant.beta.json'),
  variantNightly: join(ROOT, 'config', 'variant.nightly.json'),
  cli: join(ROOT, 'apps', 'cli'),
  runtimeBindings: join(ROOT, 'packages', 'runtime-bindings'),
  desktop: join(ROOT, 'apps', 'desktop'),
  vscode: join(ROOT, 'apps', 'vscode-extension'),
  runtime: join(ROOT, 'apps', 'runtime'),
  sdk: join(ROOT, 'packages', 'sdk'),
};
const RUNTIME_BOOTSTRAP_ASSETS = [
  'runtime-constraints-minimal.txt',
  'runtime-constraints-lazy-document-tools.txt',
  'runtime-constraints.txt',
];

const SECRET_RE = /(TOKEN|PASSWORD|SECRET|KEY|PRIVATE|AUTH|JWT|APPLE_API)/i;
// Gateway/registry/auth/web-client defaults now come from the shared
// prod-vs-dev table; only the BFF URL has no entry there yet.
const {
  defaultRuntimeApiGatewayUrl,
  defaultRuntimeRegistryUrl,
  defaultWebClientUrl,
  isNonProdReleaseVariant,
} = require('../config/infra-urls.cjs');
// Public PyPI unless a release sets its own index (PSH_PYPI_INDEX_URL).
const DEFAULT_PYPI_INDEX_URL = 'https://pypi.org/simple';
const checkedReleaseEnvs = new WeakSet();
let redactionEnv = process.env;

function parseEnvValue(raw) {
  const value = raw.trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function loadInfraEnv(env = process.env) {
  const candidates = [
    env.PSH_INFRA_ENV ? resolve(env.PSH_INFRA_ENV) : null,
    join(ROOT, 'config', 'infra.env'),
  ].filter(Boolean);

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const assignment = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
      const equalsAt = assignment.indexOf('=');
      if (equalsAt <= 0) continue;
      const key = assignment.slice(0, equalsAt).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (env[key] !== undefined) continue;
      env[key] = parseEnvValue(assignment.slice(equalsAt + 1));
    }
    return file;
  }
  return null;
}

function releaseChannelInput(env, explicitChannel) {
  return explicitChannel
    || env.ELECTRON_UPDATE_CHANNEL
    || env.RELEASE_CHANNEL
    || env.CHANNEL
    || 'stable';
}

function applyReleaseChannel(env, explicitChannel = null) {
  const channel = normalizeReleaseChannel(releaseChannelInput(env, explicitChannel));
  env.RELEASE_CHANNEL = channel.releaseChannel;
  env.CHANNEL = channel.releaseChannel;
  env.ELECTRON_UPDATE_CHANNEL = channel.electronUpdateChannel;
  env.NPM_DIST_TAG = channel.electronUpdateChannel;
  return channel;
}

function explicitProcessReleaseChannel(explicitChannel = null) {
  return explicitChannel
    || process.env.ELECTRON_UPDATE_CHANNEL
    || process.env.RELEASE_CHANNEL
    || process.env.CHANNEL
    || null;
}

function applyVariantRuntimeDefaults(env, shellEnv = process.env) {
  if (!isNonProdReleaseVariant(env)) return;
  const devDefaults = {
    RUNTIME_API_GATEWAY_URL: defaultRuntimeApiGatewayUrl(env),
    RUNTIME_REGISTRY_URL: defaultRuntimeRegistryUrl(env),
    WEB_CLIENT_URL: defaultWebClientUrl(env),
  };
  for (const [key, value] of Object.entries(devDefaults)) {
    const shellValue = shellEnv[key];
    if (shellValue !== undefined && String(shellValue).trim() !== '') continue;
    env[key] = value;
  }
}

function releaseEnv(channel = null) {
  const explicitChannel = explicitProcessReleaseChannel(channel);
  const shellEnv = { ...process.env };
  const env = { ...process.env };
  loadInfraEnv(env);
  redactionEnv = env;
  env.VERSION = readFileSync(join(ROOT, 'config', 'VERSION'), 'utf8').trim();
  const releaseChannel = applyReleaseChannel(env, explicitChannel);
  env.PSH_VARIANT = releaseChannel.releaseChannel === 'beta' ? 'beta'
    : releaseChannel.releaseChannel === 'nightly' ? 'nightly'
    : releaseChannel.releaseChannel === 'dev' ? 'dev'
    : 'prod';
  env.PSH_VARIANT_FILE = releaseChannel.releaseChannel === 'nightly'
    ? PATHS.variantNightly
    : releaseChannel.releaseChannel === 'beta' ? PATHS.variantBeta : PATHS.variantProd;
  applyVariantRuntimeDefaults(env, shellEnv);
  // Hard-disable cross-channel updater-metadata generation. If a leaked
  // shell env or `infra.env` line sets ELECTRON_GENERATE_ALL_CHANNELS=1,
  // a beta build would emit `latest.yml` pointing at the beta version and
  // poison stable users' auto-updater feed. Operators who genuinely need
  // both channels must invoke electron-builder directly, outside the
  // release CLI.
  env.ELECTRON_GENERATE_ALL_CHANNELS = '0';
  env.NPM_CONFIG_CACHE = env.NPM_CONFIG_CACHE || join(ROOT, '.npm-cache');
  env.UV_CACHE_DIR = env.UV_CACHE_DIR || join(ROOT, '.uv-cache');
  env.PYPI_INDEX_URL = env.PSH_PYPI_INDEX_URL || env.PYPI_INDEX_URL || DEFAULT_PYPI_INDEX_URL;
  env.UV_INDEX_STRATEGY = env.UV_INDEX_STRATEGY || 'first-index';
  env.UV_INDEX_URL = env.UV_INDEX_URL || env.PYPI_INDEX_URL;
  const extraIndex = env.UV_EXTRA_INDEX_URL || env.PSH_PYPI_EXTRA_INDEX_URL || env.PYPI_EXTRA_INDEX_URL;
  if (extraIndex) env.UV_EXTRA_INDEX_URL = extraIndex;
  // Optional binary mirrors for Electron and electron-builder; unset means
  // their GitHub release defaults.
  if (env.PSH_ELECTRON_MIRROR) env.ELECTRON_MIRROR = env.PSH_ELECTRON_MIRROR;
  if (env.PSH_ELECTRON_BUILDER_BINARIES_MIRROR) {
    env.ELECTRON_BUILDER_BINARIES_MIRROR = env.PSH_ELECTRON_BUILDER_BINARIES_MIRROR;
  }
  if (env.APPLE_API_KEY_ISSUER && !env.APPLE_API_ISSUER) {
    env.APPLE_API_ISSUER = env.APPLE_API_KEY_ISSUER;
  }
  return env;
}

function vscodeExtensionPackageName(env) {
  const channel = normalizeReleaseChannel(env.RELEASE_CHANNEL || env.ELECTRON_UPDATE_CHANNEL || env.CHANNEL || 'stable');
  return vscodeExtensionMetadataForChannel(channel.releaseChannel).packageName;
}

function vscodeArtifactFilename(env) {
  return vscodeVsixFilename(vscodeExtensionPackageName(env), env.VERSION);
}

function redact(value, env = redactionEnv) {
  let output = String(value);
  for (const [key, val] of Object.entries(env)) {
    if (!val || String(val).length < 6 || !SECRET_RE.test(key)) continue;
    output = output.split(val).join('<redacted>');
  }
  return output;
}

function displayCommand(command, args) {
  return [command, ...args].map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(' ');
}

function run(command, args = [], options = {}) {
  const cwd = options.cwd || ROOT;
  const env = options.env || process.env;
  const signal = options.signal;
  const label = options.label || command;
  // Concurrent runs tag every line, or their logs interleave unreadably.
  const prefix = options.prefix;
  console.log(`[release] ${label}: ${redact(displayCommand(command, args), env)}`);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: prefix ? ['inherit', 'pipe', 'pipe'] : 'inherit',
      signal,
      // pnpm, npm and npx are .cmd shims on Windows, which only a shell runs.
      shell: process.platform === 'win32',
    });
    if (prefix) {
      for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
        createInterface({ input: from, crlfDelay: Infinity }).on('line', (line) => to.write(`${prefix}${line}\n`));
      }
    }
    child.on('error', reject);
    child.on('exit', (code, signalName) => {
      if (code === 0) {
        resolvePromise();
      } else {
        reject(new Error(`${label} failed with ${signalName || `exit ${code}`}`));
      }
    });
  });
}

async function runGroup(tasks, env) {
  const controller = new AbortController();
  let failed = false;
  await Promise.all(tasks.map(async (task) => {
    try {
      await task.run({ env, signal: controller.signal });
    } catch (error) {
      if (!failed) {
        failed = true;
        controller.abort();
      }
      throw error;
    }
  }));
}

function requireCommand(name) {
  const result = spawn(process.platform === 'win32' ? 'where' : 'command', process.platform === 'win32' ? [name] : ['-v', name], {
    shell: process.platform !== 'win32',
    stdio: 'ignore',
  });
  return new Promise((resolvePromise, reject) => {
    result.on('exit', (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`Missing required command: ${name}`));
    });
  });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function packageVersion(dir) {
  return readJson(join(dir, 'package.json')).version;
}

function pyprojectVersion(dir) {
  const text = readFileSync(join(dir, 'pyproject.toml'), 'utf8');
  const match = text.match(/^version\s*=\s*"([^"]+)"/m);
  return match?.[1] || null;
}

function checkReleaseVersionChannel(env) {
  const channel = normalizeReleaseChannel(env.RELEASE_CHANNEL || env.ELECTRON_UPDATE_CHANNEL || env.CHANNEL).releaseChannel;
  const prerelease = isPrereleaseVersion(env.VERSION);
  if (usesPrereleaseVersions(channel) && !prerelease) {
    throw new Error(
      `${channel === 'nightly' ? 'Nightly' : 'Beta'} releases must use a prerelease version, got ${env.VERSION}. `
      + 'Run: node scripts/release-cli.mjs release --channel=beta, or apply the beta version before manual stages.',
    );
  }
  if (channel === 'stable' && prerelease) {
    throw new Error(`Stable releases must use a stable x.y.z version, got ${env.VERSION}.`);
  }
}

function checkVersions(env) {
  checkReleaseVersionChannel(env);
  const expected = env.VERSION;
  const expectedPython = toPep440Version(expected);
  const checks = [
    ['cli', packageVersion(PATHS.cli)],
    ['runtime-bindings', packageVersion(PATHS.runtimeBindings)],
    ['desktop', packageVersion(PATHS.desktop)],
    ['vscode-extension', packageVersion(PATHS.vscode)],
  ];
  for (const [label, actual] of checks) {
    if (actual !== expected) {
      throw new Error(`${label} has version ${actual}, expected ${expected}`);
    }
  }
  for (const [label, actual] of [
    ['runtime', pyprojectVersion(PATHS.runtime)],
    ['sdk', pyprojectVersion(PATHS.sdk)],
  ]) {
    if (actual !== expectedPython) {
      throw new Error(`${label} has version ${actual}, expected ${expectedPython}`);
    }
  }
}

function firstConfiguredEnv(env, keys) {
  for (const key of keys) {
    const value = env[key];
    if (value !== undefined && String(value).trim()) {
      return { key, value: String(value) };
    }
  }
  return null;
}

function releaseEnvEntry(env, label, keys, defaultValue, fallbackKeys = []) {
  const configured = firstConfiguredEnv(env, keys);
  if (configured) {
    return {
      label,
      keys,
      required: keys.join(' or '),
      value: configured.value,
      source: configured.key,
      defaulted: false,
      missing: false,
    };
  }

  const fallback = firstConfiguredEnv(env, fallbackKeys);
  if (fallback) {
    return {
      label,
      keys,
      required: keys.join(' or '),
      value: fallback.value,
      source: `fallback:${fallback.key}`,
      defaulted: false,
      missing: true,
    };
  }

  return {
    label,
    keys,
    required: keys.join(' or '),
    value: defaultValue || '',
    source: defaultValue ? 'default' : 'missing',
    defaulted: Boolean(defaultValue),
    missing: true,
  };
}

function optionalEntry(entry) {
  return { ...entry, optional: true };
}

function releaseEnvEntries(env) {
  // psh Cloud is optional: a release built without any of these still runs
  // fully locally, and users connect to psh Cloud only if they want it.
  return [
    optionalEntry(releaseEnvEntry(env, 'RUNTIME_API_GATEWAY_URL', ['RUNTIME_API_GATEWAY_URL'], defaultRuntimeApiGatewayUrl(env))),
    optionalEntry(releaseEnvEntry(env, 'RUNTIME_REGISTRY_URL', ['RUNTIME_REGISTRY_URL'], defaultRuntimeRegistryUrl(env))),
    // psh Cloud sign-in: the deployment's Supabase project. The anon key is a
    // public client key; never put the service-role key here.
    optionalEntry(releaseEnvEntry(env, 'RUNTIME_SUPABASE_URL', ['RUNTIME_SUPABASE_URL', 'SUPABASE_URL'], '')),
    optionalEntry(releaseEnvEntry(env, 'RUNTIME_SUPABASE_ANON_KEY', ['RUNTIME_SUPABASE_ANON_KEY', 'SUPABASE_ANON_KEY'], '')),
    optionalEntry(releaseEnvEntry(env, 'WEB_CLIENT_URL', ['WEB_CLIENT_URL', 'PSH_WEB_CLIENT_URL'], defaultWebClientUrl(env))),
    optionalEntry(releaseEnvEntry(env, 'WEB_CLIENT_BFF_URL', ['WEB_CLIENT_BFF_URL'], '')),
    releaseEnvEntry(env, 'PYPI_INDEX_URL', ['PYPI_INDEX_URL', 'PSH_PYPI_INDEX_URL'], DEFAULT_PYPI_INDEX_URL),
    // Desktop app updates come from GitHub Releases; the owner defaults to the
    // `OWNER` placeholder until the project has a public repository. The
    // gateway feed is used only when DESKTOP_UPDATE_GATEWAY_URL is set. See
    // apps/desktop/electron-builder.config.cjs.
    optionalEntry(releaseEnvEntry(env, 'PSH_UPDATE_GITHUB_OWNER', ['PSH_UPDATE_GITHUB_OWNER', 'PSH_GITHUB_RELEASE_OWNER'], 'OWNER')),
    optionalEntry(releaseEnvEntry(env, 'PSH_UPDATE_GITHUB_REPO', ['PSH_UPDATE_GITHUB_REPO', 'PSH_GITHUB_RELEASE_REPO'], 'psh')),
    optionalEntry(releaseEnvEntry(env, 'DESKTOP_UPDATE_GATEWAY_URL', ['DESKTOP_UPDATE_GATEWAY_URL'], '')),
  ];
}

function releaseEnvSummaryValue(entry) {
  if (!entry.value) return '<missing>';
  if (entry.keys.some((key) => SECRET_RE.test(key) && !key.endsWith('_URL'))) return '<redacted>';
  return entry.value;
}

function releaseEnvSummary(env) {
  return releaseEnvEntries(env).map((entry) => ({
    key: entry.label,
    value: releaseEnvSummaryValue(entry),
    source: entry.source,
  }));
}

function allowDefaultReleaseEnv(env) {
  return env.PSH_ALLOW_DEFAULT_RELEASE_ENV === '1';
}

function checkReleaseEnv(env, options = {}) {
  const entries = releaseEnvEntries(env);
  const required = entries.filter((entry) => !entry.optional);
  const missing = required.filter((entry) => entry.missing && !entry.defaulted).map((entry) => entry.required);
  const defaults = required.filter((entry) => entry.defaulted).map((entry) => entry.label);
  const allowDefaults = allowDefaultReleaseEnv(env);
  if ((missing.length > 0 || defaults.length > 0) && !allowDefaults) {
    const parts = [];
    if (missing.length > 0) {
      parts.push(`Missing required baked release env: ${missing.join(', ')}`);
    }
    if (defaults.length > 0) {
      parts.push(`Default release env values are not allowed without PSH_ALLOW_DEFAULT_RELEASE_ENV=1: ${defaults.join(', ')}`);
    }
    throw new Error(parts.join('\n'));
  }

  if (options.log !== false && !checkedReleaseEnvs.has(env)) {
    console.log('[release] baked env summary:');
    for (const entry of releaseEnvSummary(env)) {
      console.log(`[release]   ${entry.key}=${entry.value} (${entry.source})`);
    }
    checkedReleaseEnvs.add(env);
  }
}

function checkRuntimeReleaseConfig(env) {
  checkReleaseEnv(env);
}

/**
 * Build-time values baked into Desktop bootstrap/UI files. A placeholder whose
 * value is not configured stays in place; the runtime treats an unreplaced
 * `__PSH_*__` as unset and falls back to its own default.
 */
function replacementMap(env) {
  const entries = [
    // Runtime package index for the bootstrap installer.
    ['__PSH_RUNTIME_PYPI_INDEX_URL__', env.PSH_RUNTIME_PYPI_INDEX_URL || ''],
    ['__PSH_PYPI_EXTRA_INDEX_URL__', env.PSH_PYPI_EXTRA_INDEX_URL || env.PYPI_EXTRA_INDEX_URL || ''],
    // Web client (Chat-mode embedded webview). Read from WEB_CLIENT_URL or
    // PSH_WEB_CLIENT_URL; fall back to the deployment for this release variant.
    ['__PSH_WEB_CLIENT_URL__', env.WEB_CLIENT_URL || env.PSH_WEB_CLIENT_URL || defaultWebClientUrl(env)],
    // Base URL for managed prereq binaries (uv/node/git/python).
    ['__PSH_ARTIFACT_BASE_URL__', env.ARTIFACT_BASE_URL || ''],
  ];
  return new Map(entries.filter(([, value]) => value));
}

function injectPlaceholders(target, env) {
  if (!existsSync(target)) return;
  const stat = statSync(target);
  if (stat.isDirectory()) {
    for (const child of readdirSync(target)) injectPlaceholders(join(target, child), env);
    return;
  }
  if (!/\.(?:cjs|mjs|js|sh|ps1)$/.test(target)) return;
  let source = readFileSync(target, 'utf8');
  let changed = false;
  for (const [placeholder, value] of replacementMap(env)) {
    if (!source.includes(placeholder)) continue;
    source = source.split(placeholder).join(value);
    changed = true;
  }
  if (changed) writeFileSync(target, source);
}

function releaseVariantPath(env) {
  const channel = normalizeReleaseChannel(env.RELEASE_CHANNEL || env.ELECTRON_UPDATE_CHANNEL || env.CHANNEL);
  if (channel.releaseChannel === 'nightly') return PATHS.variantNightly;
  return channel.releaseChannel === 'beta' ? PATHS.variantBeta : PATHS.variantProd;
}

function releaseVariantManifest(env) {
  const manifest = readJson(releaseVariantPath(env));
  return {
    ...manifest,
    electronUpdateChannel: env.ELECTRON_UPDATE_CHANNEL,
  };
}

function copyVariantTargets(env) {
  const targets = [
    join(PATHS.cli, 'variant.json'),
    join(PATHS.runtimeBindings, 'variant.json'),
    join(PATHS.vscode, 'variant.json'),
    join(PATHS.runtime, 'local_runtime', 'variant.json'),
  ];
  const manifest = `${JSON.stringify(releaseVariantManifest(env), null, 2)}\n`;
  for (const target of targets) {
    writeFileSync(target, manifest);
  }
}

function prepareBootstrapAssets(env, options = {}) {
  for (const asset of ['runtime-constraints-minimal.txt', 'runtime-constraints.txt']) {
    const path = join(PATHS.runtimeBindings, 'scripts', 'runtime-bootstrap', asset);
    assertFastMcpPackageAlignment(readFileSync(path, 'utf8'), asset);
  }
  rmSync(PATHS.generatedBootstrap, { recursive: true, force: true });
  mkdirSync(PATHS.generatedBootstrap, { recursive: true });
  for (const asset of RUNTIME_BOOTSTRAP_ASSETS) {
    copyFileSync(
      join(PATHS.runtimeBindings, 'scripts', 'runtime-bootstrap', asset),
      join(PATHS.generatedBootstrap, asset),
    );
  }
  injectPlaceholders(PATHS.generatedBootstrap, env);
  if (options.copyVariants !== false) copyVariantTargets(env);
}

function removeBuildOutputs() {
  rmSync(PATHS.artifacts, { recursive: true, force: true });
  rmSync(PATHS.generatedRuntimeBinary, { recursive: true, force: true });
  mkdirSync(PATHS.artifacts, { recursive: true });
  for (const dir of [
    join(PATHS.cli, 'dist'),
    join(PATHS.runtimeBindings, 'dist'),
    join(PATHS.desktop, 'out'),
    join(PATHS.desktop, 'release'),
    join(PATHS.vscode, 'dist'),
  ]) {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Full supported target matrix. A single macOS host can produce these via
// cargo-zigbuild (Apple targets native, Linux/Windows cross-linked through zig).
// Override with PSH_RUNTIME_BINARY_PLATFORMS for per-runner subsets.
const RUNTIME_BINARY_TARGETS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
  'linux-arm64',
  'win32-x64',
];

function runtimeBinaryTargets(env) {
  const override = String(env.PSH_RUNTIME_BINARY_PLATFORMS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const targets = override.length > 0 ? override : RUNTIME_BINARY_TARGETS;
  const unsupported = targets.filter((target) => !RUNTIME_BINARY_TARGETS.includes(target));
  if (unsupported.length > 0) {
    throw new Error(`Unsupported runtime binary target(s): ${unsupported.join(', ')}`);
  }
  return targets;
}

function runtimeExecutableName(command, platform) {
  if (platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(command)) {
    return `${command}.exe`;
  }
  return command;
}

function archListFromEnv(env, envName, fallback) {
  const raw = String(env[envName] || '').trim();
  return raw
    ? raw.split(',').map((value) => value.trim()).filter(Boolean)
    : fallback;
}

function desktopRuntimePlatformKeys(platforms, env) {
  const keys = [];
  for (const platform of platforms) {
    if (platform === 'mac') {
      keys.push(...archListFromEnv(env, 'PSH_MAC_ARCH', ['arm64', 'x64']).map((arch) => `darwin-${arch}`));
    } else if (platform === 'win') {
      keys.push(...archListFromEnv(env, 'PSH_WIN_ARCH', ['x64']).map((arch) => `win32-${arch}`));
    } else if (platform === 'linux') {
      keys.push(...archListFromEnv(env, 'PSH_LINUX_ARCH', ['x64', 'arm64']).map((arch) => `linux-${arch}`));
    } else {
      throw new Error(`Unknown desktop platform "${platform}"`);
    }
  }
  const uniqueKeys = [...new Set(keys)];
  const unsupported = uniqueKeys.filter((target) => !RUNTIME_BINARY_TARGETS.includes(target));
  if (unsupported.length > 0) {
    throw new Error(`Unsupported desktop runtime target(s): ${unsupported.join(', ')}`);
  }
  return uniqueKeys;
}

function desktopBuildJobs(platforms, env) {
  return desktopRuntimePlatformKeys(platforms, env).map((platformKey) => {
    const [runtimePlatform, arch] = platformKey.split('-');
    const desktopPlatform = runtimePlatform === 'darwin'
      ? 'mac'
      : runtimePlatform === 'win32'
        ? 'win'
        : runtimePlatform;
    const archEnvName = desktopPlatform === 'mac'
      ? 'PSH_MAC_ARCH'
      : desktopPlatform === 'win'
        ? 'PSH_WIN_ARCH'
        : 'PSH_LINUX_ARCH';
    return { desktopPlatform, platformKey, arch, archEnvName };
  });
}

// After staging every target into the shared runtime-bin, assert the merged
// manifest actually lists each target and the launcher file exists on disk.
// Guards the clean/preserve footgun where a missed flag drops a platform.
function verifyStagedRuntimeBinaries(packageDirs, targets, options = {}) {
  for (const packageDir of packageDirs) {
    const runtimeBinDir = join(packageDir, 'runtime-bin');
    const manifestPath = join(runtimeBinDir, 'manifest.json');
    if (!existsSync(manifestPath)) {
      throw new Error(`Runtime binary staging incomplete: missing ${manifestPath}`);
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const platforms = manifest.platforms && typeof manifest.platforms === 'object' && !Array.isArray(manifest.platforms)
      ? manifest.platforms
      : {};
    const missing = targets.filter((target) => {
      const entry = platforms[target];
      if (!entry || typeof entry.path !== 'string') return true;
      return !existsSync(join(runtimeBinDir, entry.path));
    });
    if (missing.length > 0) {
      throw new Error(`Runtime binary staging incomplete in ${packageDir}/runtime-bin: missing ${missing.join(', ')}`);
    }
    if (options.expectedCommand) {
      const wrongCommand = targets.filter((target) => {
        const entry = platforms[target];
        if (!entry || typeof entry.path !== 'string') return false;
        const [platform] = target.split('-');
        return basename(entry.path) !== runtimeExecutableName(options.expectedCommand, platform);
      });
      if (wrongCommand.length > 0) {
        throw new Error(
          `Runtime binary staging incomplete in ${packageDir}/runtime-bin: wrong launcher command for ${wrongCommand.join(', ')} `
          + `(expected ${options.expectedCommand})`,
        );
      }
    }
  }
}

/**
 * When the launchers are hosted (PSH_RUNTIME_BINARY_BASE_URL), record each
 * platform's download URL and the canonical manifest URL so remote Spaces can
 * fetch them. Without a base URL the manifest describes the bundled launchers
 * only.
 */
function annotateRuntimeBinaryManifestFile(manifestPath, env) {
  const baseUrl = String(env.PSH_RUNTIME_BINARY_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!baseUrl) return null;
  const manifest = readJson(manifestPath);
  const version = String(manifest.runtimeVersion || '').trim();
  if (!version) throw new Error(`${manifestPath} needs runtimeVersion`);
  const root = `${baseUrl}/psh-local-runtime/${version}`;
  manifest.artifactManifest = `${root}/manifest.json`;
  for (const [platformKey, entry] of Object.entries(manifest.platforms || {})) {
    const normalized = typeof entry === 'string' ? { path: entry } : { ...entry };
    normalized.url = `${root}/${platformKey}-${basename(normalized.path)}`;
    manifest.platforms[platformKey] = normalized;
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

async function buildRuntimeBinary(env, signal, only = null, except = null) {
  const packageDirs = runtimeBinaryPackageDirs(only, except);
  if (packageDirs.length === 0) return;
  const packageDirArgs = packageDirs.flatMap((dir) => ['--package-dir', dir]);
  const targets = runtimeBinaryTargets(env);
  for (const [index, target] of targets.entries()) {
    const [platform, arch] = target.split('-');
    const args = [
      'scripts/build-runtime-pyapp.mjs',
      '--platform', platform,
      '--arch', arch,
      // Clean stale binaries on the first target, then merge the rest so the
      // shared runtime-bin keeps one launcher + manifest entry per target.
      ...(index === 0 ? [] : ['--preserve-package-runtime-bin']),
      ...packageDirArgs,
    ];
    await run('node', args, {
      cwd: ROOT,
      env,
      signal,
      label: `build runtime PyApp launcher (${target})`,
    });
  }
  verifyStagedRuntimeBinaries(packageDirs, targets, {
    expectedCommand: releaseVariantManifest(env).runtimeCommand,
  });
  for (const packageDir of packageDirs) {
    annotateRuntimeBinaryManifestFile(join(packageDir, 'runtime-bin', 'manifest.json'), env);
    injectPlaceholders(join(packageDir, 'runtime-bin'), env);
  }
}

async function buildRuntimeBindings(env, signal) {
  await run('pnpm', ['--filter', 'psh-runtime-bindings', 'run', 'build'], { env, signal, label: 'build runtime-bindings' });
  injectPlaceholders(join(PATHS.runtimeBindings, 'dist'), env);
}

async function buildCli(env, signal) {
  await run('node', ['build.mjs'], { cwd: PATHS.cli, env, signal, label: 'build cli' });
  injectPlaceholders(join(PATHS.cli, 'dist'), env);
  // pnpm pack writes the exact psh-runtime-bindings version over `workspace:*`.
  await run('pnpm', ['pack', '--pack-destination', PATHS.artifacts], { cwd: PATHS.cli, env, signal, label: 'pack cli' });
}

// ── Desktop cross-platform packaging ─────────────────────────────────────────
// `mac` builds natively on a macOS host; `win`/`linux` need Wine + Linux
// packaging tooling, so they run inside the `electronuserland/builder:wine`
// image. node-pty ships N-API prebuilts for every target, so the container does
// NO native compilation — its `pnpm install` just unpacks prebuilts.

const DESKTOP_PLATFORM_FLAG = { mac: '--mac', win: '--win', linux: '--linux' };
const HOST_DESKTOP_PLATFORM = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform] || null;
const BUILDER_IMAGE = process.env.PSH_BUILDER_IMAGE || 'electronuserland/builder:wine';
// Workspace node_modules dirs shadowed by named volumes during the container
// build so its Linux install never clobbers the host's (mac) node_modules.
const WORKSPACE_NODE_MODULES = ['', 'apps/cli', 'packages/runtime-bindings', 'apps/desktop', 'apps/vscode-extension'];

function resolveDesktopPlatforms(env) {
  const raw = String(env.PSH_DESKTOP_PLATFORMS || '').trim();
  const requested = raw
    ? raw.split(',').map((p) => p.trim()).filter(Boolean)
    : (HOST_DESKTOP_PLATFORM ? [HOST_DESKTOP_PLATFORM] : []);
  for (const p of requested) {
    if (!DESKTOP_PLATFORM_FLAG[p]) {
      throw new Error(`Unknown desktop platform "${p}" in PSH_DESKTOP_PLATFORMS (expected mac, win, linux)`);
    }
  }
  return requested;
}

function findAppBundles(root) {
  if (!existsSync(root)) return [];
  const apps = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const absolute = join(root, entry.name);
    if (entry.name.endsWith('.app')) {
      apps.push(absolute);
      continue;
    }
    apps.push(...findAppBundles(absolute));
  }
  return apps;
}

async function verifyMacDesktopCodeSign(platforms, signal) {
  if (!platforms.includes('mac')) return;
  if (process.platform !== 'darwin') return;
  // An explicitly unsigned build (electron-builder told not to look for an
  // identity) has no signature to verify.
  if (process.env.CSC_IDENTITY_AUTO_DISCOVERY === 'false') return;

  const apps = findAppBundles(join(PATHS.desktop, 'release'));
  if (apps.length === 0) {
    throw new Error('mac desktop build produced no .app bundle to verify');
  }
  for (const appPath of apps) {
    await run('codesign', ['--verify', '--deep', '--strict', '--verbose=4', appPath], {
      cwd: PATHS.desktop,
      signal,
      label: `verify mac code signature (${basename(appPath)})`,
    });
  }
}

function macUpdaterMetadataFilename(electronUpdateChannel, arch = 'arm64') {
  const prefix = normalizeReleaseChannel(electronUpdateChannel).electronUpdateChannel;
  return arch === 'x64' ? `${prefix}-mac-x86.yml` : `${prefix}-mac.yml`;
}

// Electron 44 needs macOS 13. electron-updater skips an update whose metadata
// names a newer OS than the one it runs on, so a macOS 12 install stays on the
// build it has instead of downloading one that cannot start. It compares
// against `os.release()`, which on macOS is the Darwin version: macOS 13 is
// Darwin 22. electron-builder writes the plist minimum but not this field.
const MAC_UPDATE_MINIMUM_DARWIN_VERSION = '22.0.0';

function withMacMinimumSystemVersion(metadata) {
  const line = `minimumSystemVersion: ${MAC_UPDATE_MINIMUM_DARWIN_VERSION}`;
  const existing = /^minimumSystemVersion:.*$/m;
  if (existing.test(metadata)) return metadata.replace(existing, line);
  return `${metadata.replace(/\n*$/, '\n')}${line}\n`;
}

/**
 * Which feed the packaged desktop reads, mirroring electron-builder.config.cjs:
 * the psh Cloud gateway only when DESKTOP_UPDATE_GATEWAY_URL opts in, GitHub
 * Releases otherwise.
 */
function desktopUpdateFeedProvider(env) {
  return String(env.DESKTOP_UPDATE_GATEWAY_URL || '').trim() ? 'generic' : 'github';
}

function updaterMetadataFilesBlock(lines) {
  const start = lines.findIndex((line) => /^files:\s*$/.test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && /^\s+\S/.test(lines[end])) end += 1;
  return { start, end };
}

/**
 * Append the x64 `files:` entries to the ARM64 metadata. electron-updater's
 * MacUpdater picks the arm64 file on Apple silicon and the other on Intel
 * from one list, which is what a GitHub Releases feed needs: it has no
 * `?arch=x64` query to route Intel installs to a separate file.
 */
function mergeMacUpdaterMetadata(arm64Metadata, x64Metadata) {
  const x64Lines = x64Metadata.split(/\r?\n/);
  const x64Files = updaterMetadataFilesBlock(x64Lines);
  if (!x64Files) return arm64Metadata;
  const armLines = arm64Metadata.split(/\r?\n/);
  const armFiles = updaterMetadataFilesBlock(armLines);
  if (!armFiles) return arm64Metadata;
  return [
    ...armLines.slice(0, armFiles.end),
    ...x64Lines.slice(x64Files.start + 1, x64Files.end),
    ...armLines.slice(armFiles.end),
  ].join('\n');
}

function writeMacUpdaterMetadataSnapshots(electronUpdateChannel, snapshots, options = {}) {
  const releaseDir = options.releaseDir || join(PATHS.desktop, 'release');
  if (snapshots.size === 0) return;

  const standardMetadataPath = join(
    releaseDir,
    macUpdaterMetadataFilename(electronUpdateChannel, 'arm64'),
  );
  const x64MetadataPath = join(
    releaseDir,
    macUpdaterMetadataFilename(electronUpdateChannel, 'x64'),
  );
  const x64Metadata = snapshots.get('x64');
  const arm64Metadata = snapshots.get('arm64');

  if (x64Metadata != null) {
    writeFileSync(x64MetadataPath, withMacMinimumSystemVersion(x64Metadata));
  } else {
    rmSync(x64MetadataPath, { force: true });
  }
  if (arm64Metadata != null) {
    // The gateway feed keeps the established channel filename ARM64-only for
    // existing clients; Intel packages ask it for the x86 metadata with
    // `?arch=x64`. GitHub Releases has no such routing, so for that feed
    // (options.mergeArchitectures) the standard file lists both.
    const standardMetadata = options.mergeArchitectures && x64Metadata != null
      ? mergeMacUpdaterMetadata(arm64Metadata, x64Metadata)
      : arm64Metadata;
    writeFileSync(standardMetadataPath, withMacMinimumSystemVersion(standardMetadata));
  } else {
    // electron-builder always writes the standard filename, including for an
    // x64-only job. Remove it so an Intel manifest can never replace the
    // established ARM64 feed accidentally; the publish gate will fail closed.
    rmSync(standardMetadataPath, { force: true });
  }
}

function packageDesktopJob(job, env, signal, options = {}) {
  // Each job builds a single arch ([archEnvName]=arch). The config's afterPack
  // hook copies only that arch's binary plus the source manifest out of the
  // runtime-bin directory. CI manifests may also carry the canonical
  // cross-platform manifest URL for downstream consumers.
  return run('npx', ['electron-builder', '--config', 'electron-builder.config.cjs', DESKTOP_PLATFORM_FLAG[job.desktopPlatform], '--publish', 'never'], {
    cwd: PATHS.desktop,
    env: {
      ...env,
      [job.archEnvName]: job.arch,
      PSH_DESKTOP_RUNTIME_BIN_RESOURCE_DIR: join(PATHS.runtimeBindings, 'runtime-bin'),
      PSH_RUNTIME_BOOTSTRAP_RESOURCE_DIR: PATHS.generatedBootstrap,
      ELECTRON_UPDATE_CHANNEL: env.ELECTRON_UPDATE_CHANNEL,
      ...options.env,
    },
    signal,
    label: `package desktop (${job.platformKey})`,
    prefix: options.prefix,
  });
}

function eitherSignal(first, second) {
  if (!first || !second) return first || second;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([first, second]);
  const controller = new AbortController();
  for (const signal of [first, second]) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/**
 * Package the macOS architectures concurrently, one electron-builder run each.
 * Nearly all of an arch's packaging is codesign plus Apple's notary round trip
 * (about four minutes apiece), and nothing ties the runs together once each
 * has its own output and staging directory: electron-builder writes the same
 * <channel>-mac.yml for every arch, and the config re-stages the diagnostics
 * payloads and the secrets pointer on every load.
 *
 * Each run's output then moves into release/ in job order, so the layout is
 * what one sequential run per arch left. Returns each arch's channel metadata.
 */
async function packageMacJobsConcurrently(jobs, env, signal, options = {}) {
  const releaseDir = options.releaseDir || join(PATHS.desktop, 'release');
  const stagingRoot = options.stagingRoot || PATHS.generatedDesktopPack;
  const pack = options.pack || packageDesktopJob;
  const metadataFile = macUpdaterMetadataFilename(env.ELECTRON_UPDATE_CHANNEL);
  const runs = jobs.map((job) => ({
    job,
    outputDir: join(releaseDir, `.pack-${job.arch}`),
    stagingDir: join(stagingRoot, job.arch),
  }));
  for (const { outputDir, stagingDir } of runs) {
    rmSync(outputDir, { recursive: true, force: true });
    rmSync(stagingDir, { recursive: true, force: true });
  }
  await runGroup(runs.map(({ job, outputDir, stagingDir }) => ({
    run: ({ signal: groupSignal }) => pack(job, env, eitherSignal(signal, groupSignal), {
      env: { PSH_DESKTOP_RELEASE_DIR: outputDir, PSH_DESKTOP_STAGING_DIR: stagingDir },
      prefix: runs.length > 1 ? `[${job.arch}] ` : undefined,
    }),
  })), env);

  const snapshots = new Map();
  for (const { job, outputDir } of runs) {
    for (const entry of readdirSync(outputDir)) {
      // electron-builder's own scratch (.icon-icns): every run makes one, and
      // nothing after packaging reads it.
      if (entry.startsWith('.')) continue;
      const from = join(outputDir, entry);
      if (entry === metadataFile) {
        snapshots.set(job.arch, readFileSync(from, 'utf8'));
        continue;
      }
      const to = join(releaseDir, entry);
      if (existsSync(to)) {
        // Every run writes electron-builder's debug files (and any other
        // channel's metadata); the later arch's copy wins, as it did when the
        // runs were sequential. Any other name from two arches is a collision.
        if (!/\.ya?ml$/i.test(entry)) {
          throw new Error(`package desktop (${job.platformKey}) produced ${entry}, which an earlier architecture also produced`);
        }
        rmSync(to, { force: true });
      }
      renameSync(from, to);
    }
    rmSync(outputDir, { recursive: true, force: true });
  }
  return snapshots;
}

/**
 * electron-vite build → bake placeholders → electron-builder package, for the
 * given platforms. Runs natively wherever invoked: the host Mac for `mac`, the
 * Linux Wine container for `win`/`linux`. Does NOT clean `desktop/release/` —
 * `build()` cleans once up front so native + container artifacts accumulate.
 */
async function buildDesktopNative(env, platforms, signal) {
  if (!platforms || platforms.length === 0) return;
  await buildDesktopJs(env, signal);
  await packageDesktopNative(env, platforms, signal);
}

/** The JS half of buildDesktopNative: the bundle in desktop/out every package reads. */
async function buildDesktopJs(env, signal) {
  await run('npx', ['electron-vite', 'build'], { cwd: PATHS.desktop, env, signal, label: 'build desktop app' });
  verifyPierreThemeBundle(join(PATHS.desktop, 'out', 'renderer', 'assets'));
  injectPlaceholders(join(PATHS.desktop, 'out'), env);
}

/** The packaging half of buildDesktopNative, over an existing desktop/out. */
async function packageDesktopNative(env, platforms, signal) {
  if (!platforms || platforms.length === 0) return;
  const jobs = desktopBuildJobs(platforms, env);
  for (const job of jobs.filter((job) => job.desktopPlatform !== 'mac')) {
    await packageDesktopJob(job, env, signal);
  }
  // Upload only after every architecture has built and Mac metadata has been
  // split. Publishing per architecture can briefly (or permanently, if the
  // ARM64 job fails) replace the established feed with x64 metadata.
  const macJobs = jobs.filter((job) => job.desktopPlatform === 'mac');
  const macUpdaterMetadataSnapshots = macJobs.length > 0
    ? await packageMacJobsConcurrently(macJobs, env, signal)
    : new Map();
  writeMacUpdaterMetadataSnapshots(env.ELECTRON_UPDATE_CHANNEL, macUpdaterMetadataSnapshots, {
    mergeArchitectures: desktopUpdateFeedProvider(env) === 'github',
  });
  await verifyMacDesktopCodeSign(platforms, signal);
  normalizeDesktopReleaseArtifacts(env);
}

/**
 * Build `win`/`linux` desktop targets inside the electron-builder Wine image.
 * Re-invokes this same release CLI (`build-desktop`) in the container so
 * placeholder-baking, bootstrap assets, and artifact normalization are reused
 * verbatim. The container reconstructs the full release env from the mounted
 * `infra.env` + `VERSION` + `--channel`; we only pass routing flags + arch
 * overrides, and force signing OFF (the container has no certs).
 */
async function buildDesktopInDocker(env, platforms, signal) {
  await requireCommand('docker');
  const channel = normalizeReleaseChannel(env.RELEASE_CHANNEL || env.ELECTRON_UPDATE_CHANNEL || env.CHANNEL).releaseChannel;
  const dockerArgs = [
    'run', '--rm',
    '-v', `${REPO_ROOT}:/project`,
    '-v', 'psh-build-cache:/root/.cache',
    '-w', '/project',
  ];
  for (const dir of WORKSPACE_NODE_MODULES) {
    const containerPath = ['/project', dir, 'node_modules'].filter(Boolean).join('/');
    dockerArgs.push('-v', `psh-build-nm-${dir.replaceAll('/', '-') || 'root'}:${containerPath}`);
  }
  const passthrough = {
    PSH_IN_BUILD_CONTAINER: '1',
    PSH_DESKTOP_PLATFORMS: platforms.join(','),
    RELEASE_SIGNING_REQUIRED: '0',
    PSH_WIN_ARCH: env.PSH_WIN_ARCH,
    PSH_LINUX_ARCH: env.PSH_LINUX_ARCH,
  };
  for (const [key, value] of Object.entries(passthrough)) {
    if (value === undefined || value === null || value === '') continue;
    dockerArgs.push('-e', `${key}=${value}`);
  }
  dockerArgs.push(
    BUILDER_IMAGE,
    'bash', '-lc',
    `corepack enable && pnpm install --frozen-lockfile && node scripts/release-cli.mjs build-desktop --channel=${channel} --platforms=${platforms.join(',')}`,
  );
  await run('docker', dockerArgs, { cwd: REPO_ROOT, env, signal, label: `package desktop in docker (${platforms.join(',')})` });
}

async function buildDesktop(env, signal) {
  // Inside the container every requested platform is host-native (the container
  // IS the Linux host) — package directly, no further Docker recursion.
  if (env.PSH_IN_BUILD_CONTAINER === '1') {
    await buildDesktopNative(env, resolveDesktopPlatforms(env), signal);
    return;
  }
  const platforms = resolveDesktopPlatforms(env);
  const native = HOST_DESKTOP_PLATFORM ? platforms.filter((p) => p === HOST_DESKTOP_PLATFORM) : [];
  const foreign = platforms.filter((p) => !native.includes(p));
  if (native.length > 0) await buildDesktopNative(env, native, signal);
  if (foreign.length > 0) await buildDesktopInDocker(env, foreign, signal);
}

async function buildVscode(env, signal) {
  rmSync(join(PATHS.vscode, 'dist'), { recursive: true, force: true });
  await run('npx', ['vite', 'build', '--config', 'webview-ui/vite.config.ts'], { cwd: PATHS.vscode, env, signal, label: 'build vscode webview' });
  await run('npx', ['esbuild', 'src/extension.ts', '--bundle', '--platform=node', '--format=cjs', '--outfile=dist/extension.cjs', '--external:vscode', '--log-override:empty-import-meta=silent'], {
    cwd: PATHS.vscode,
    env,
    signal,
    label: 'build vscode extension',
  });
  injectPlaceholders(join(PATHS.vscode, 'dist'), env);
  await run('npx', [
    '@vscode/vsce',
    'package',
    '--out',
    join(PATHS.artifacts, vscodeArtifactFilename(env)),
    '--no-dependencies',
    '--no-yarn',
    '--allow-missing-repository',
    '--skip-license',
  ], {
    cwd: PATHS.vscode,
    env,
    signal,
    label: 'package vscode vsix',
  });
}

async function buildWheel(name, cwd, env, signal) {
  await run('uv', ['build', '--wheel', '--out-dir', PATHS.artifacts], { cwd, env, signal, label: `build ${name} wheel` });
  if (name === 'runtime') {
    await verifyRuntimeWheelConfig(env, signal);
  }
}

async function verifyRuntimeWheelConfig(env, signal) {
  const version = env.PSH_RUNTIME_PACKAGE_VERSION || env.VERSION;
  const wheel = selectWheel('runtime', version);
  const python = env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  await run(python, [join(ROOT, 'scripts', 'verify-runtime-wheel-config.py'), wheel], {
    cwd: ROOT,
    env,
    signal,
    label: 'verify runtime wheel embedded config and variant',
  });
  return wheel;
}

function matchesTarget(name, value) {
  if (!value) return false;
  return String(value).split(',').map((part) => part.trim()).filter(Boolean).includes(name);
}

function filterTasks(tasks, only = null, except = null) {
  return tasks.filter((task) => {
    if (only && !matchesTarget(task.name, only)) return false;
    if (except && matchesTarget(task.name, except)) return false;
    return true;
  });
}

function buildTasks(only = null, except = null) {
  const tasks = [
    { name: 'cli', run: ({ env, signal }) => buildCli(env, signal) },
    { name: 'desktop', run: ({ env, signal }) => buildDesktop(env, signal) },
    { name: 'vscode', run: ({ env, signal }) => buildVscode(env, signal) },
    { name: 'runtime', run: ({ env, signal }) => buildWheel('runtime', PATHS.runtime, env, signal) },
    { name: 'sdk', run: ({ env, signal }) => buildWheel('sdk', PATHS.sdk, env, signal) },
  ];
  return filterTasks(tasks, only, except);
}

/**
 * PEP-440-aware wheel filename matchers. Build the regex that matches a
 * wheel for the *current* env.VERSION only — uv/pip emit
 * `${dist}-${pyVersion}-py3-none-any.whl` (with `_` replacing `-` in
 * `dist`). The trailing `-` after the version is the boundary that stops
 * a stable run (`pyVersion=26.515.0`) from accidentally matching a
 * leftover beta wheel (`psh_local_runtime-26.515.0b1-py3-none-any.whl`)
 * — that name has `26.515.0b1-py3...` not `26.515.0-py3...`.
 *
 * Exported so the regression tests can pin the boundary semantics.
 */
function wheelDistName(name) {
  if (name === 'runtime') return 'psh_local_runtime';
  if (name === 'sdk') return 'psh_sdk';
  throw new Error(`Unknown wheel target: ${name}`);
}

function currentVersionWheelRegex(name, version) {
  const dist = wheelDistName(name);
  const pyVersion = toPep440Version(version);
  return new RegExp(`^${escapeForRegex(dist)}-${escapeForRegex(pyVersion)}-`);
}

/**
 * Locate the single wheel for `name` whose filename matches the current
 * env.VERSION. Mirrors the desktop publish posture: any stale wheel
 * (prior version, opposite-channel beta, etc.) is a hard error, not
 * silently filtered. Without this, a standalone `publish --only=runtime`
 * with a leftover wheel in `artifacts/` would publish the wrong version.
 */
function selectWheel(name, version, options = {}) {
  if (!version) throw new Error('selectWheel requires the current env.VERSION');
  const dist = wheelDistName(name);
  const artifactsDir = options.artifactsDir || PATHS.artifacts;
  if (!existsSync(artifactsDir)) {
    throw new Error(`Refusing to publish ${name} wheel for VERSION=${version}: missing artifacts directory ${artifactsDir}`);
  }
  const allWheels = readdirSync(artifactsDir)
    .filter((file) => !file.startsWith('.'))
    .filter((file) => new RegExp(`^${escapeForRegex(dist)}-.*\\.whl$`).test(file))
    .sort();
  const versionPattern = currentVersionWheelRegex(name, version);
  const matched = allWheels.filter((file) => versionPattern.test(file));
  const stale = allWheels.filter((file) => !versionPattern.test(file));

  const issues = [];
  if (matched.length === 0) {
    issues.push(`no ${name} wheel for VERSION=${version} (PEP-440 ${toPep440Version(version)})`);
  }
  if (matched.length > 1) {
    issues.push(`multiple ${name} wheels match VERSION=${version}: ${matched.join(', ')}`);
  }
  if (stale.length > 0) {
    issues.push(`stale ${name} wheel(s) in artifacts/: ${stale.join(', ')}`);
  }
  if (issues.length > 0) {
    throw new Error(
      `Refusing to publish ${name} wheel: ${issues.join('; ')}. `
      + `Run \`release-cli build --channel=...\` or clean ${artifactsDir} before re-running publish.`,
    );
  }
  return join(artifactsDir, matched[0]);
}

/**
 * Belt-and-suspenders preflight inside publishDesktop. `verify()` already
 * rejects cross-channel metadata after a fresh build, but a standalone
 * `release-cli publish` run does NOT call verify, so a stale
 * `latest*.yml`/`beta*.yml` left over in `desktop/release/` from a prior
 * channel build could be uploaded by electron-builder. Refuse to publish
 * if the files we're about to push include metadata for the wrong channel.
 */
function assertChannelMetadataIsClean(electronUpdateChannel, files) {
  const ownPrefix = normalizeReleaseChannel(electronUpdateChannel).electronUpdateChannel;
  const stray = files.find((file) => {
    const base = file.split(/[\\/]/).pop() || '';
    return UPDATE_METADATA_FILE_PATTERN.test(base) && !base.startsWith(ownPrefix);
  });
  if (stray) {
    throw new Error(
      `Refusing to publish desktop on channel "${electronUpdateChannel}": `
      + `cross-channel updater metadata "${stray}" is staged for upload. `
      + 'Run `pnpm release:clean-generated` (or `release-cli build --channel=...`) before re-running publish.',
    );
  }
}

function escapeForRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build the boundary-anchored regex that matches a desktop installer/artifact
 * filename for the *current* env.VERSION, across all six platform/arch targets
 * (mac dmg+zip, win NSIS, linux AppImage+deb). The version must appear as a
 * delimited token — preceded by `-` or `_`, and immediately followed by an
 * arch/extension boundary:
 *
 *   - `.`              extension start, e.g. `-<ver>.exe`, `-<ver>.AppImage`,
 *                      `-Setup-<ver>.exe`, `-<ver>.dmg`
 *   - `-arm64`/`-x64`  mac/win/AppImage arch suffix, e.g. `-<ver>-arm64.dmg`,
 *                      `-<ver>-arm64-mac.zip`, `-<ver>-x64.exe`
 *   - `-mac`           electron-builder's x64 mac zip suffix, e.g.
 *                      `-<ver>-mac.zip`
 *   - `_amd64`/`_arm64` deb arch suffix, e.g. `_<ver>_amd64.deb`
 *
 * The trailing boundary is what stops a stable run (`version=26.515.0`) from
 * accepting a leftover beta build (`pshBeta-26.515.0-beta.1-arm64.dmg`): after
 * `26.515.0` the beta filename has `-beta`, which is none of `.` / `-arm64` /
 * `-x64` / `-mac` / `_amd64` / `_arm64`, so it is rejected. For beta runs the version
 * itself carries `-beta.N`, so neighboring beta numbers don't collide either.
 *
 * Exported so the regression test can pin the boundary semantics.
 */
function currentVersionBinaryRegex(version) {
  return new RegExp(
    `[-_]${escapeForRegex(version)}(?:\\.|-(?:arm64|x64|mac)|_(?:amd64|arm64))`,
    'i',
  );
}

function artifactFilenameWithoutSpaces(filename) {
  return filename.replace(/\s+/g, '-');
}

function normalizeDesktopReleaseArtifacts(env, options = {}) {
  const releaseDir = options.releaseDir || join(PATHS.desktop, 'release');
  if (!existsSync(releaseDir)) return [];

  const renames = [];
  const replacements = new Map();
  for (const file of readdirSync(releaseDir).sort()) {
    if (!isDesktopPublishArtifact(file) || !/\s/.test(file)) continue;
    const normalized = artifactFilenameWithoutSpaces(file);
    if (normalized === file) continue;
    const from = join(releaseDir, file);
    const to = join(releaseDir, normalized);
    if (existsSync(to)) {
      throw new Error(`Refusing to normalize desktop artifact ${file}: ${normalized} already exists`);
    }
    renameSync(from, to);
    replacements.set(file, normalized);
    renames.push({ from: file, to: normalized });
  }

  if (replacements.size > 0) {
    const metadataPrefix = normalizeReleaseChannel(env.ELECTRON_UPDATE_CHANNEL).electronUpdateChannel;
    for (const file of readdirSync(releaseDir).sort()) {
      if (!new RegExp(`^${metadataPrefix}.*\\.ya?ml$`, 'i').test(file)) continue;
      const metadataFile = join(releaseDir, file);
      let content = readFileSync(metadataFile, 'utf8');
      const original = content;
      for (const [from, to] of replacements) {
        content = content.split(from).join(to);
      }
      if (content !== original) writeFileSync(metadataFile, content);
    }
  }

  return renames;
}

/**
 * Validate and select release-dir contents that belong to BOTH the current
 * channel AND the current version. The previous version only filtered
 * metadata by channel, so a stale beta DMG (or an old-version DMG) sitting
 * in `desktop/release/` would silently get uploaded by a standalone
 * `publish --only=desktop` run. Now:
 *
 *   - Updater metadata YAML files are kept iff the prefix matches this
 *     channel (`latest*.yml` for stable, `beta*.yml` for beta). This spans
 *     all platforms: `<channel>.yml` (Windows), `<channel>-mac.yml`,
 *     `<channel>-linux.yml`.
 *   - Installer binaries (dmg/zip/exe/AppImage/deb + blockmaps) are kept iff
 *     the filename carries `-${env.VERSION}` for this version, boundary-
 *     anchored across platforms (see {@link currentVersionBinaryRegex}). Any
 *     leftover binary from a prior build, prior version, or the other channel
 *     is a hard error, not something silently ignored.
 *   - The selected set must include at least one installer, and — for every
 *     platform whose installers are present — that platform's updater metadata
 *     (mac→`<channel>-mac.yml`, win→`<channel>.yml`, linux→`<channel>-linux.yml`),
 *     blockmaps beside each updatable installer (dmg/zip/exe; AppImage's is
 *     optional, deb has none), and no orphan blockmaps.
 */
function selectDesktopPublishFiles(electronUpdateChannel, version, options = {}) {
  if (!version) throw new Error('selectDesktopPublishFiles requires the current env.VERSION');
  const ownPrefix = electronUpdateChannel === 'latest' ? 'latest' : electronUpdateChannel;
  const versionPattern = currentVersionBinaryRegex(version);
  const releaseDir = options.releaseDir || join(PATHS.desktop, 'release');
  if (!existsSync(releaseDir)) throw new Error(`Missing desktop release directory: ${releaseDir}`);

  const selected = [];
  const rejected = [];
  const publishable = readdirSync(releaseDir)
    .filter(isDesktopPublishArtifact)
    .sort();

  for (const file of publishable) {
    const isMetadata = UPDATE_METADATA_FILE_PATTERN.test(file);
    if (isMetadata) {
      if (new RegExp(`^${ownPrefix}.*\\.ya?ml$`, 'i').test(file)) {
        selected.push(file);
      } else {
        rejected.push(`${file} (metadata for another channel)`);
      }
      continue;
    }

    if (versionPattern.test(file)) {
      selected.push(file);
    } else {
      rejected.push(`${file} (not VERSION=${version})`);
    }
  }

  const issues = [];
  if (publishable.length === 0) {
    issues.push('no desktop release artifacts found');
  }
  if (rejected.length > 0) {
    issues.push(`rejected publishable artifact(s): ${rejected.join(', ')}`);
  }

  const selectedBaseNames = new Set(selected);

  // Every published installer must ship WITH its own platform's updater
  // metadata, or auto-update for that platform resolves to a 404. The generic
  // feed (electron-updater) fetches `<channel>.yml` on Windows,
  // `<channel>-mac.yml` on macOS, `<channel>-linux.yml` on Linux.
  const hasMacInstaller = selected.some((file) => /\.(?:dmg|zip)$/i.test(file));
  const hasMacX64Installer = selected.some(
    (file) => /\.(?:dmg|zip)$/i.test(file) && !/(?:arm64|aarch64)/i.test(file),
  );
  const hasWinInstaller = selected.some((file) => /\.exe$/i.test(file));
  const hasLinuxInstaller = selected.some((file) => /\.(?:AppImage|deb)$/i.test(file));
  if (!hasMacInstaller && !hasWinInstaller && !hasLinuxInstaller) {
    issues.push(`no desktop installer for VERSION=${version}`);
  }
  const platformMetadata = [
    { present: hasMacInstaller, yml: `${ownPrefix}-mac.yml`, label: 'macOS' },
    { present: hasWinInstaller, yml: `${ownPrefix}.yml`, label: 'Windows' },
    { present: hasLinuxInstaller, yml: `${ownPrefix}-linux.yml`, label: 'Linux' },
  ];
  for (const { present, yml, label } of platformMetadata) {
    if (present && !selectedBaseNames.has(yml)) {
      issues.push(`missing ${yml} (electron-updater metadata for the ${label} installer(s))`);
    }
  }
  const macX64Metadata = `${ownPrefix}-mac-x86.yml`;
  if (hasMacX64Installer && !selectedBaseNames.has(macX64Metadata)) {
    issues.push(`missing ${macX64Metadata} (Marketplace metadata for the macOS Intel installer(s))`);
  }

  // dmg/zip (mac) and exe (NSIS) always emit a `.blockmap` for differential
  // updates; AppImage's is optional and deb has none, so only the former are
  // required. Orphan blockmaps (no matching installer) are always rejected.
  const missingBlockmaps = selected
    .filter((file) => /\.(?:dmg|zip|exe)$/i.test(file))
    .filter((file) => !selectedBaseNames.has(`${file}.blockmap`));
  if (missingBlockmaps.length > 0) {
    issues.push(`missing blockmap(s): ${missingBlockmaps.map((file) => `${file}.blockmap`).join(', ')}`);
  }

  const orphanBlockmaps = selected
    .filter((file) => /\.blockmap$/i.test(file))
    .filter((file) => !selectedBaseNames.has(file.replace(/\.blockmap$/i, '')));
  if (orphanBlockmaps.length > 0) {
    issues.push(`orphan blockmap(s): ${orphanBlockmaps.join(', ')}`);
  }
  const unnormalized = selected.filter(
    (file) => /\.(?:dmg|zip|exe|AppImage|deb|blockmap)$/i.test(file) && /\s/.test(file),
  );
  if (unnormalized.length > 0) {
    issues.push(`unnormalized desktop artifact filename(s): ${unnormalized.join(', ')}`);
  }

  if (issues.length > 0) {
    throw new Error(
      `Refusing to publish desktop on channel "${electronUpdateChannel}" for VERSION=${version}: `
      + `${issues.join('; ')}. `
      + `Run \`release-cli build --channel=...\` or clean ${releaseDir} before re-running publish.`,
    );
  }

  return selected.map((file) => join('release', file));
}

function isDesktopPublishArtifact(file) {
  if (file.startsWith('.')) return false;
  if (file === 'builder-debug.yml') return false;
  return (
    /\.(?:dmg|zip|exe|AppImage|deb|blockmap)$/.test(file)
    || UPDATE_METADATA_FILE_PATTERN.test(file)
  );
}

function shouldBuildRuntimeBindings(only, except) {
  if (except && matchesTarget('runtime-bindings', except)) return false;
  if (!only) return true;
  return ['runtime-bindings', 'cli', 'vscode'].some((name) => matchesTarget(name, only));
}

function validateBuildSelection(only = null, except = null) {
  const runtimeBindingsRequested = shouldBuildRuntimeBindings(only, except);
  const dependentRequested = ['cli', 'vscode'].some((name) => (
    (!only || matchesTarget(name, only))
    && (!except || !matchesTarget(name, except))
  ));
  if (dependentRequested && !runtimeBindingsRequested) {
    throw new Error(
      'Building CLI or VS Code requires runtime-bindings in the same release selection.',
    );
  }
  return { runtimeBindingsRequested };
}

function runtimeBinaryPackageDirs(only = null, except = null) {
  const dirs = [];
  if (shouldBuildRuntimeBindings(only, except)) dirs.push(PATHS.runtimeBindings);
  return dirs;
}

function shouldBuildRuntimeBinary(only, except) {
  return runtimeBinaryPackageDirs(only, except).length > 0;
}

async function build(env, only = null, except = null) {
  const { runtimeBindingsRequested } = validateBuildSelection(only, except);
  await Promise.all([requireCommand('node'), requireCommand('pnpm'), requireCommand('uv')]);
  checkVersions(env);
  checkRuntimeReleaseConfig(env);
  removeBuildOutputs();
  prepareBootstrapAssets(env);
  const runtimeWheelNeededForPyApp = shouldBuildRuntimeBinary(only, except);
  if (runtimeWheelNeededForPyApp) {
    await buildWheel('runtime', PATHS.runtime, env);
    // The launcher installs the runtime wheel's dependencies. psh-sdk (built
    // here at this release's version) and psh-ripgrep come from local wheels.
    await buildWheel('sdk', PATHS.sdk, env);
    const findLinks = [PATHS.artifacts, join(ROOT, 'dist', 'psh-ripgrep'), env.PSH_RUNTIME_FIND_LINKS]
      .filter(Boolean)
      .join(',');
    await buildRuntimeBinary({ ...env, PSH_RUNTIME_FIND_LINKS: findLinks }, undefined, only, except);
  }
  if (runtimeBindingsRequested) {
    await buildRuntimeBindings(env);
    await run('pnpm', ['pack', '--pack-destination', PATHS.artifacts], { cwd: PATHS.runtimeBindings, env, label: 'pack runtime-bindings' });
  }
  const tasks = buildTasks(only, except)
    .filter((task) => !(runtimeWheelNeededForPyApp && (task.name === 'runtime' || task.name === 'sdk')));
  if (tasks.length === 0 && !runtimeBindingsRequested) {
    throw new Error(`Unknown build target: ${only || except}`);
  }
  await runGroup(tasks, env);
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const RELEASE_UNITS = ['runtime-bindings', 'cli', 'runtime', 'sdk', 'vscode', 'desktop'];

function selectedReleaseUnits(only = null, except = null) {
  return new Set(RELEASE_UNITS.filter((name) => (
    (!only || matchesTarget(name, only)) && (!except || !matchesTarget(name, except))
  )));
}

async function verify(env, only = null, except = null) {
  checkVersions(env);
  checkReleaseEnv(env);
  const selected = selectedReleaseUnits(only, except);
  if (selected.size === 0) throw new Error(`Unknown verify target: ${only || except}`);
  const required = [];
  if (selected.has('cli')) {
    // `applyReleaseVersions` rewrites cli/package.json `name` per channel
    // (psh-cli for stable, psh-cli-beta for beta), and `npm pack` emits
    // `<name>-<version>.tgz`. Read the name from disk so beta verify
    // looks for `psh-cli-beta-<version>.tgz` instead of the stable form.
    const cliPkg = readJson(join(PATHS.cli, 'package.json'));
    required.push(`${cliPkg.name}-${env.VERSION}.tgz`);
  }
  if (selected.has('runtime-bindings')) required.push(`psh-runtime-bindings-${env.VERSION}.tgz`);
  if (selected.has('vscode')) required.push(vscodeArtifactFilename(env));
  for (const file of required) {
    if (!existsSync(join(PATHS.artifacts, file))) throw new Error(`Missing artifact: ${file}`);
  }
  // Wheels are version-scoped via selectWheel: the same fail-closed posture
  // as desktop publish. A stale `psh_local_runtime-26.514.0-...whl` left
  // over from a prior build would be rejected by selectWheel even though
  // the old `findArtifact` lookup would have happily picked it up.
  if (selected.has('runtime')) selectWheel('runtime', env.VERSION);
  if (selected.has('sdk')) selectWheel('sdk', env.VERSION);
  if (selected.has('desktop')) {
    const updateChannel = normalizeReleaseChannel(env.ELECTRON_UPDATE_CHANNEL).electronUpdateChannel;
    normalizeDesktopReleaseArtifacts(env);
    const desktopFiles = selectDesktopPublishFiles(updateChannel, env.VERSION);
    assertChannelMetadataIsClean(updateChannel, desktopFiles);
  }
  if (existsSync(PATHS.artifacts)) {
    for (const file of readdirSync(PATHS.artifacts).filter((name) => !name.startsWith('.'))) {
      const full = join(PATHS.artifacts, file);
      if (statSync(full).isFile()) console.log(`[release] artifact ${file} sha256=${sha256(full)}`);
    }
  }
}

function parseArgs(argv) {
  const args = { command: 'build', only: null, except: null, channel: null };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (['build', 'verify'].includes(value)) {
      args.command = value;
    } else if (value === '--only') {
      args.only = argv[++index];
    } else if (value.startsWith('--only=')) {
      args.only = value.slice('--only='.length);
    } else if (value === '--except') {
      args.except = argv[++index];
    } else if (value.startsWith('--except=')) {
      args.except = value.slice('--except='.length);
    } else if (value === '--channel') {
      args.channel = argv[++index];
    } else if (value.startsWith('--channel=')) {
      args.channel = value.slice('--channel='.length);
    } else {
      throw new Error(`Unknown argument: ${value}`);
    }
  }
  return args;
}

const DIRECT_ENTRYPOINT_ERROR = 'scripts/release.mjs is an internal build graph module. Use scripts/release-cli.mjs so date-based versions, sanity checks, and generated variant files run before release.';

async function main(argv = process.argv.slice(2)) {
  void argv;
  throw new Error(DIRECT_ENTRYPOINT_ERROR);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.error(`[release] ERROR: ${DIRECT_ENTRYPOINT_ERROR}`);
  process.exit(1);
}

export {
  assertFastMcpPackageAlignment,
  assertChannelMetadataIsClean,
  build,
  buildDesktopJs,
  buildDesktopNative,
  packageDesktopNative,
  buildRuntimeBindings,
  buildTasks,
  desktopBuildJobs,
  desktopRuntimePlatformKeys,
  resolveDesktopPlatforms,
  checkReleaseEnv,
  checkVersions,
  currentVersionBinaryRegex,
  currentVersionWheelRegex,
  artifactFilenameWithoutSpaces,
  isDesktopPublishArtifact,
  loadInfraEnv,
  macUpdaterMetadataFilename,
  normalizeDesktopReleaseArtifacts,
  normalizeReleaseChannel,
  parseArgs,
  prepareBootstrapAssets,
  redact,
  releaseEnv,
  releaseEnvSummary,
  requireCommand,
  runtimeBinaryPackageDirs,
  runtimeBinaryTargets,
  verifyStagedRuntimeBinaries,
  verifyRuntimeWheelConfig,
  validateBuildSelection,
  writeMacUpdaterMetadataSnapshots,
  desktopUpdateFeedProvider,
  packageMacJobsConcurrently,
  run,
  selectDesktopPublishFiles,
  selectWheel,
  verify,
  replacementMap,
};
