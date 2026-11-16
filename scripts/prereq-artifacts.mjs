// Managed prereq binaries (uv/node/git/python): their upstream download URLs
// and the artifact layout a mirror (ARTIFACT_BASE_URL) serves them under.

import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SUPPORTED_PREREQ_TARGETS = Object.freeze(['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64']);
const SUPPORTED_PREREQ_TARGET_SET = new Set(SUPPORTED_PREREQ_TARGETS);
const MIRRORED_PREREQ_NAMES = Object.freeze(['git', 'node', 'python', 'uv']);
const DEFAULT_PREREQS_LOCK = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'release', 'prereqs.lock.json');

function resolvePrereqUpstreamUrl(name, version, platformArch, tag = '') {
  validatePrereqTarget(platformArch, `${name}@${version}`);
  if (name === 'uv') {
    return {
      'darwin-arm64': `https://github.com/astral-sh/uv/releases/download/${version}/uv-aarch64-apple-darwin.tar.gz`,
      'darwin-x64': `https://github.com/astral-sh/uv/releases/download/${version}/uv-x86_64-apple-darwin.tar.gz`,
      'linux-x64': `https://github.com/astral-sh/uv/releases/download/${version}/uv-x86_64-unknown-linux-gnu.tar.gz`,
      'linux-arm64': `https://github.com/astral-sh/uv/releases/download/${version}/uv-aarch64-unknown-linux-gnu.tar.gz`,
      'win32-x64': `https://github.com/astral-sh/uv/releases/download/${version}/uv-x86_64-pc-windows-msvc.zip`,
      'win32-arm64': `https://github.com/astral-sh/uv/releases/download/${version}/uv-aarch64-pc-windows-msvc.zip`,
    }[platformArch] || '';
  }
  if (name === 'node') {
    return {
      'darwin-arm64': `https://nodejs.org/dist/v${version}/node-v${version}-darwin-arm64.tar.gz`,
      'darwin-x64': `https://nodejs.org/dist/v${version}/node-v${version}-darwin-x64.tar.gz`,
      'linux-x64': `https://nodejs.org/dist/v${version}/node-v${version}-linux-x64.tar.xz`,
      'linux-arm64': `https://nodejs.org/dist/v${version}/node-v${version}-linux-arm64.tar.xz`,
      'win32-x64': `https://nodejs.org/dist/v${version}/node-v${version}-win-x64.zip`,
      'win32-arm64': `https://nodejs.org/dist/v${version}/node-v${version}-win-arm64.zip`,
    }[platformArch] || '';
  }
  if (name === 'git') {
    if (!tag) throw new Error('git prereq entry needs a tag field');
    return {
      'darwin-arm64': `https://github.com/desktop/dugite-native/releases/download/v${version}/dugite-native-${tag}-macOS-arm64.tar.gz`,
      'darwin-x64': `https://github.com/desktop/dugite-native/releases/download/v${version}/dugite-native-${tag}-macOS-x64.tar.gz`,
      'linux-x64': `https://github.com/desktop/dugite-native/releases/download/v${version}/dugite-native-${tag}-ubuntu-x64.tar.gz`,
      'linux-arm64': `https://github.com/desktop/dugite-native/releases/download/v${version}/dugite-native-${tag}-ubuntu-arm64.tar.gz`,
      'win32-x64': `https://github.com/desktop/dugite-native/releases/download/v${version}/dugite-native-${tag}-windows-x64.tar.gz`,
      'win32-arm64': `https://github.com/desktop/dugite-native/releases/download/v${version}/dugite-native-${tag}-windows-arm64.tar.gz`,
    }[platformArch] || '';
  }
  if (name === 'python') {
    if (!tag) throw new Error('python prereq entry needs a tag field');
    return {
      'darwin-arm64': `https://github.com/astral-sh/python-build-standalone/releases/download/${tag}/cpython-${version}+${tag}-aarch64-apple-darwin-install_only_stripped.tar.gz`,
      'darwin-x64': `https://github.com/astral-sh/python-build-standalone/releases/download/${tag}/cpython-${version}+${tag}-x86_64-apple-darwin-install_only_stripped.tar.gz`,
      'linux-x64': `https://github.com/astral-sh/python-build-standalone/releases/download/${tag}/cpython-${version}+${tag}-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz`,
      'linux-arm64': `https://github.com/astral-sh/python-build-standalone/releases/download/${tag}/cpython-${version}+${tag}-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz`,
      'win32-x64': `https://github.com/astral-sh/python-build-standalone/releases/download/${tag}/cpython-${version}+${tag}-x86_64-pc-windows-msvc-install_only_stripped.tar.gz`,
      'win32-arm64': `https://github.com/astral-sh/python-build-standalone/releases/download/${tag}/cpython-${version}+${tag}-aarch64-pc-windows-msvc-install_only_stripped.tar.gz`,
    }[platformArch] || '';
  }
  throw new Error(`Unknown prereq name: ${name}`);
}

function validatePrereqTarget(platformArch, label = 'prereq') {
  if (!SUPPORTED_PREREQ_TARGET_SET.has(platformArch)) {
    throw new Error(`${label} has unsupported target "${platformArch}". Supported targets: ${SUPPORTED_PREREQ_TARGETS.join(', ')}`);
  }
  return platformArch;
}

function resolvePrereqArchiveType(name, platformArch) {
  validatePrereqTarget(platformArch, `${name} archive`);
  if (`${name}-${platformArch}` === 'uv-win32-x64') return 'zip';
  if (`${name}-${platformArch}` === 'uv-win32-arm64') return 'zip';
  if (`${name}-${platformArch}` === 'node-linux-x64') return 'tar.xz';
  if (`${name}-${platformArch}` === 'node-linux-arm64') return 'tar.xz';
  if (`${name}-${platformArch}` === 'node-win32-x64') return 'zip';
  if (`${name}-${platformArch}` === 'node-win32-arm64') return 'zip';
  return 'tar.gz';
}

function prereqArtifactBasename(upstreamUrl) {
  return basename(new URL(upstreamUrl).pathname);
}

function prereqRelpath(name, version, platformArch, tag = '') {
  // Mirror and verify both address artifacts by their upstream basename so the
  // managed layout matches PyApp's filename_from_url expectations (no aliasing).
  const upstreamUrl = resolvePrereqUpstreamUrl(name, version, platformArch, tag);
  return `binaries/${name}/${version}/${prereqArtifactBasename(upstreamUrl)}`;
}

function prereqArtifactRelpaths(name, version, platformArch, tag = '') {
  const upstreamUrl = resolvePrereqUpstreamUrl(name, version, platformArch, tag);
  if (!upstreamUrl) return [];
  return [prereqRelpath(name, version, platformArch, tag)];
}

function prereqExtension(name, platformArch) {
  return resolvePrereqArchiveType(name, platformArch);
}

function validatePrereqsLock(lock, lockFile = DEFAULT_PREREQS_LOCK) {
  if (!lock || typeof lock !== 'object' || Array.isArray(lock)) {
    throw new Error(`${lockFile} must contain a JSON object`);
  }
  for (const name of Object.keys(lock)) {
    if (name.startsWith('$')) continue;
    if (!MIRRORED_PREREQ_NAMES.includes(name)) {
      throw new Error(`${lockFile} has unknown prereq "${name}"`);
    }
    const spec = lock[name];
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new Error(`${lockFile} entry "${name}" must be an object`);
    }
    if (typeof spec.version !== 'string' || !spec.version.trim()) {
      throw new Error(`${lockFile} entry "${name}" needs a non-empty version`);
    }
    if (!Array.isArray(spec.platforms) || spec.platforms.length === 0) {
      throw new Error(`${lockFile} entry "${name}" needs at least one platform target`);
    }
    for (const platformArch of spec.platforms) {
      if (typeof platformArch !== 'string') {
        throw new Error(`${lockFile} entry "${name}" has a non-string platform target`);
      }
      validatePrereqTarget(platformArch, `${lockFile} entry "${name}"`);
      resolvePrereqUpstreamUrl(name, spec.version, platformArch, spec.tag || '');
      resolvePrereqArchiveType(name, platformArch);
    }
  }
  return lock;
}

export {
  MIRRORED_PREREQ_NAMES,
  prereqExtension,
  validatePrereqTarget,
  validatePrereqsLock,
  SUPPORTED_PREREQ_TARGETS,
  prereqArtifactRelpaths,
  resolvePrereqArchiveType,
  resolvePrereqUpstreamUrl,
};
