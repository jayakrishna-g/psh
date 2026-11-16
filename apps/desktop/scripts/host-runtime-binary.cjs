'use strict';

const fs = require('node:fs');
const path = require('node:path');

// electron-builder passes `context.arch` as the numeric `Arch` enum. Map it to
// the Node-style arch name used in runtime-bin platform keys (`darwin-arm64`…).
const ARCH_NAMES = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' };

function runtimeBinArchName(arch) {
  if (typeof arch === 'string') return arch;
  return ARCH_NAMES[arch] ?? String(arch);
}

/**
 * Copy ONLY the runtime binary for the arch being packed (plus its source
 * manifest) from `sourceRuntimeBinDir` into `<destResourcesDir>/runtime-bin`.
 *
 * We deliberately do NOT bundle the whole runtime-bin matrix (all platforms,
 * ~312 MB) into every installer. Each installer carries just its own binary;
 * the other platforms live in the CI artifact store. Platform jobs build
 * independently, so the bundled manifest carries an `artifactManifest`
 * pointer to the canonical cross-platform manifest instead of claiming that
 * its local platform map is already complete.
 *
 * Returns { destBinDir, platformKeys } describing what was copied, or null when
 * there is no manifest to bundle (dev packaging without built binaries).
 */
function copyHostRuntimeBinary({
  sourceRuntimeBinDir,
  destResourcesDir,
  platform,
  arch,
  log = () => {},
  required = false,
}) {
  const manifestSrc = path.join(sourceRuntimeBinDir, 'manifest.json');
  if (!fs.existsSync(manifestSrc)) {
    const message = `[runtime-bin] ${manifestSrc} not found`;
    if (required) throw new Error(`${message}; cannot package desktop without bundled runtime binary`);
    log(`${message}; skipping runtime binary bundling`);
    return null;
  }

  const manifest = JSON.parse(fs.readFileSync(manifestSrc, 'utf8'));
  const platforms = manifest && manifest.platforms;
  if (!platforms || typeof platforms !== 'object') {
    throw new Error(`${manifestSrc} has no platforms map`);
  }

  const archName = runtimeBinArchName(arch);
  // A `universal` mac build needs both slices' binaries side by side.
  const archKeys = archName === 'universal' ? ['arm64', 'x64'] : [archName];

  const destBinDir = path.join(destResourcesDir, 'runtime-bin');
  fs.mkdirSync(destBinDir, { recursive: true });
  fs.copyFileSync(manifestSrc, path.join(destBinDir, 'manifest.json'));

  const platformKeys = [];
  for (const archKey of archKeys) {
    const platformKey = `${platform}-${archKey}`;
    const entry = platforms[platformKey];
    const relPath = typeof entry === 'string' ? entry : entry && entry.path;
    if (!relPath) {
      throw new Error(`runtime-bin manifest has no entry for ${platformKey}; cannot bundle runtime binary`);
    }
    const src = path.join(sourceRuntimeBinDir, relPath);
    if (!fs.existsSync(src)) {
      throw new Error(`runtime binary for ${platformKey} is missing at ${src}; build it before packaging`);
    }
    const dest = path.join(destBinDir, relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    fs.chmodSync(dest, 0o755);
    platformKeys.push(platformKey);
    log(`[runtime-bin] bundled ${platformKey} -> ${dest}`);
  }

  return { destBinDir, platformKeys };
}

module.exports = { copyHostRuntimeBinary, runtimeBinArchName };
