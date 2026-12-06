#!/usr/bin/env node

// Read-only runtime dependency resolution gate. It proves the managed Python
// indexes can resolve cairnly-local-runtime plus the pinned runtime constraints for
// each supported target; it does not prepare, mirror, or publish a wheelhouse.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { toPep440Version } from './resolve-release-versions.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_PYPI_INDEX_URL = 'https://pypi.org/simple';

const RUNTIME_WHEEL_PYTHON_PLATFORMS = Object.freeze({
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'win32-x64': 'x86_64-pc-windows-msvc',
});
const RUNTIME_WHEEL_TARGETS = Object.freeze(Object.keys(RUNTIME_WHEEL_PYTHON_PLATFORMS));

function runtimeWheelPythonPlatform(platformArch) {
  const pythonPlatform = RUNTIME_WHEEL_PYTHON_PLATFORMS[platformArch];
  if (!pythonPlatform) {
    throw new Error(`Unsupported runtime wheel target: ${platformArch}`);
  }
  return pythonPlatform;
}

function runtimeWheelTargets(args = {}) {
  const targets = args.positional?.length ? args.positional : RUNTIME_WHEEL_TARGETS;
  return targets.map((target) => {
    if (!RUNTIME_WHEEL_PYTHON_PLATFORMS[target]) {
      throw new Error(`Unsupported runtime wheel target: ${target}`);
    }
    return target;
  });
}

function writeRuntimeWheelRequirements(env, args = {}) {
  const constraintsPath = args.file
    ? resolve(args.file)
    : join(ROOT, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap', 'runtime-constraints.txt');
  if (!existsSync(constraintsPath)) {
    throw new Error(`Runtime constraints file is missing: ${constraintsPath}. Run release-cli generate/build first.`);
  }
  if (!env.VERSION) {
    throw new Error('runtime wheel commands require env.VERSION');
  }
  const tempDir = mkdtempSync(join(tmpdir(), 'cairnly-runtime-wheels-'));
  const requirementsPath = join(tempDir, 'runtime-requirements.txt');
  const constraints = readFileSync(constraintsPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => !/^cairnly-local-runtime==/i.test(line.trim()));
  writeFileSync(
    requirementsPath,
    [
      `cairnly-local-runtime==${toPep440Version(env.VERSION)}`,
      ...constraints,
      '',
    ].join('\n'),
  );
  return { tempDir, requirementsPath };
}

function runtimeWheelManagedIndexUrl(env, commandName) {
  const indexUrl = env.CAIRNLY_PYPI_INDEX_URL || env.PYPI_INDEX_URL || DEFAULT_PYPI_INDEX_URL;
  if (!indexUrl) {
    throw new Error(`PYPI_INDEX_URL is required for ${commandName}`);
  }
  return indexUrl;
}

function runtimeWheelSpawnEnv(env) {
  const spawnEnv = {
    ...process.env,
    ...env,
    // Resolve the runtime constraints alone: from inside the repo, uv would
    // also apply the root pyproject's constraint-dependencies (`mcp<2`).
    UV_NO_CONFIG: '1',
    UV_NO_PROGRESS: '1',
    UV_INDEX_STRATEGY: env.UV_INDEX_STRATEGY || 'first-index',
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
    delete spawnEnv[key];
  }
  return spawnEnv;
}

const RUNTIME_WHEEL_PUBLIC_HOSTS = [
  /(^|\.)pypi\.org$/i,
  /(^|\.)pythonhosted\.org$/i,
  /(^|\.)github\.com$/i,
  /(^|\.)githubusercontent\.com$/i,
  /(^|\.)astral\.sh$/i,
];

function isPublicPypiUrl(value) {
  try {
    return RUNTIME_WHEEL_PUBLIC_HOSTS.some((pattern) => pattern.test(new URL(value).hostname));
  } catch {
    return false;
  }
}

function runtimeWheelExtraIndexUrl(env, args = {}) {
  const candidates = [
    args.extraIndexUrl,
    env.CAIRNLY_PYPI_EXTRA_INDEX_URL,
    env.PYPI_EXTRA_INDEX_URL,
    env.UV_EXTRA_INDEX_URL,
  ];
  for (const candidate of candidates) {
    const configured = String(candidate || '').trim();
    if (!configured) continue;
    if (configured === 'null') return null;
    if (!isPublicPypiUrl(configured) || args.allowPublicDownloads) return configured;
  }
  return args.allowPublicDownloads ? 'https://pypi.org/simple' : null;
}

function runtimeUvIndexArgs(indexUrl, extraIndexUrl = null) {
  const primaryIndexUrl = String(indexUrl || '').trim();
  if (!primaryIndexUrl) {
    throw new Error('A primary runtime Python package index is required.');
  }
  const fallbackIndexUrl = String(extraIndexUrl || '').trim();
  if (!fallbackIndexUrl || fallbackIndexUrl === 'null') {
    return ['--default-index', primaryIndexUrl];
  }
  // uv assigns named indexes higher priority than the default index. Keep the
  // primary index first and the extra index as the lowest-priority fallback
  // under the dependency-confusion-safe first-index strategy.
  return [
    '--index',
    primaryIndexUrl,
    '--default-index',
    fallbackIndexUrl,
  ];
}

function runtimeWheelUvArgs(env, requirementsPath, platformArch, args = {}) {
  const indexUrl = runtimeWheelManagedIndexUrl(env, 'verify-runtime-wheels');
  const extraIndexUrl = runtimeWheelExtraIndexUrl(env, args);
  return [
    'pip',
    'compile',
    '--no-cache',
    '--only-binary',
    ':all:',
    '--python-version',
    env.PYAPP_PYTHON_VERSION || env.PYTHON_VERSION || '3.12',
    '--python-platform',
    runtimeWheelPythonPlatform(platformArch),
    ...runtimeUvIndexArgs(indexUrl, extraIndexUrl),
    '--no-python-downloads',
    requirementsPath,
  ];
}

function verifyRuntimeWheels(env, args = {}, deps = {}) {
  const targets = runtimeWheelTargets(args);
  const spawn = deps.spawnSync || spawnSync;
  const { tempDir, requirementsPath } = writeRuntimeWheelRequirements(env, args);
  const results = [];
  try {
    for (const target of targets) {
      const uvArgs = runtimeWheelUvArgs(env, requirementsPath, target, args);
      const result = spawn('uv', uvArgs, {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10 * 60 * 1000,
        env: runtimeWheelSpawnEnv(env),
      });
      results.push({
        target,
        pythonPlatform: runtimeWheelPythonPlatform(target),
        ok: result.status === 0,
        status: result.status,
        signal: result.signal || null,
        stdout: result.stdout || '',
        stderr: result.stderr || '',
        error: result.error ? (result.error instanceof Error ? result.error.message : String(result.error)) : null,
      });
    }
  } finally {
    if (!deps.preserveTempDir) rmSync(tempDir, { recursive: true, force: true });
  }
  return results;
}

function runVerifyRuntimeWheels(env, args) {
  const results = verifyRuntimeWheels(env, args);
  if (args.json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    for (const result of results) {
      if (result.ok) {
        console.log(`[release] runtime wheels ok ${result.target} (${result.pythonPlatform})`);
      } else {
        const detail = (result.stderr || result.stdout || result.error || `exit ${result.status}`).trim().split('\n').slice(0, 12).join('\n');
        console.log(`[release] runtime wheels missing ${result.target} (${result.pythonPlatform})`);
        if (detail) console.log(detail);
      }
    }
  }
  if (results.some((result) => !result.ok)) {
    process.exitCode = 1;
  }
  return results;
}

export {
  runVerifyRuntimeWheels,
  runtimeUvIndexArgs,
  runtimeWheelExtraIndexUrl,
  runtimeWheelPythonPlatform,
  runtimeWheelTargets,
  verifyRuntimeWheels,
};
