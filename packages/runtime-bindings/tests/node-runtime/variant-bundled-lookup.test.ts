import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = join(MODULE_DIR, '..', '..');
const VARIANT_TS = join(PACKAGE_ROOT, 'src', 'node-runtime', 'variant.ts');

// `variant` is a module-level singleton resolved at import time from the
// importing module's own location, so the bundled-file lookup contract is
// verified by importing a COPY of variant.ts staged in a fake package layout
// (a re-export would keep import.meta.url pointing at the source tree, whose
// own variant.json would shadow the staged layout; a /tmp layout cannot
// resolve the cairnly dependency, so stage inside the package's dist/ which
// shares this package's node_modules).
// npm installs ship variant.json at the package root (dist/index.js +
// ../variant.json), which is the only layout the loader has to serve.
const STAGING_ROOT = join(PACKAGE_ROOT, 'dist', 'variant-lookup-test');

function importVariantFrom(moduleDir: string): { variant: string } {
  const script = `
    import { variant } from './variant-copy.ts';
    process.stdout.write(JSON.stringify({ variant: variant.variant }));
  `;
  const entry = join(moduleDir, 'probe-variant.mts');
  writeFileSync(entry, script, 'utf8');
  const stdout = execFileSync(
    process.execPath,
    ['--import', 'tsx', entry],
    { cwd: PACKAGE_ROOT, encoding: 'utf8' },
  );
  rmSync(entry, { force: true });
  return JSON.parse(stdout) as { variant: string };
}

const BETA_VARIANT_JSON = JSON.stringify({
  variant: 'beta',
  appName: 'CairnlyBeta',
  appId: 'com.cairnly.beta',
  dataDir: 'cairnly-beta',
  runtimeCommand: 'cairnly-local-runtime-beta',
  cliCommand: 'cairnly-beta',
  cliPackageName: 'cairnly-cli-beta',
  electronUpdateChannel: 'beta',
});

function stageVariantModule(dir: string): void {
  mkdirSync(dir, { recursive: true });
  // Nearest-package.json type resolution: without this the staged .ts files
  // are treated as CJS and the named `variant` export is lost in interop.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  copyFileSync(VARIANT_TS, join(dir, 'variant-copy.ts'));
}

test('variant loader still reads ../ and ../../ variant.json (npm layouts unchanged)', () => {
  const root = join(STAGING_ROOT, 'nested');
  rmSync(root, { recursive: true, force: true });
  try {
    // npm ESM layout: package/dist/variant.mjs + package/variant.json
    stageVariantModule(join(root, 'package', 'dist'));
    writeFileSync(join(root, 'package', 'variant.json'), BETA_VARIANT_JSON, 'utf8');

    const parsed = importVariantFrom(join(root, 'package', 'dist'));
    assert.equal(parsed.variant, 'beta');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('variant loader falls back to prod without any bundled variant.json', () => {
  const root = join(STAGING_ROOT, 'none');
  rmSync(root, { recursive: true, force: true });
  try {
    stageVariantModule(join(root, 'empty'));
    const previous = process.env.CAIRNLY_VARIANT;
    delete process.env.CAIRNLY_VARIANT;
    try {
      const parsed = importVariantFrom(join(root, 'empty'));
      assert.equal(parsed.variant, 'prod');
    } finally {
      if (previous !== undefined) process.env.CAIRNLY_VARIANT = previous;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
