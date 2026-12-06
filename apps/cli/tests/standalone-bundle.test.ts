import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The packaged CLI must be SELF-CONTAINED: it runs from
 * <Resources>/cli/index.js where no node_modules exists. Regression guard
 * for the ERR_MODULE_NOT_FOUND seen in the first bundled-CLI build: the
 * standalone bundle shipped bare `cairnly-runtime-bindings/...` specifiers that
 * only resolved because local dev runs had the workspace node_modules as a
 * fallback. These tests run the bundle from an isolated directory with NO
 * node_modules — the same conditions as the packaged app.
 */

test('standalone bundle contains no bare cairnly-runtime-bindings specifiers', () => {
  const entry = join(CLI_ROOT, 'dist', 'standalone', 'index.js');
  if (!existsSync(entry)) {
    // Produce it when absent so this test fails on missing bundle, not path.
    execFileSync('node', ['build.mjs', '--standalone'], { cwd: CLI_ROOT, stdio: 'pipe' });
  }
  const source = readFileSync(entry, 'utf8');
  const offenders = [...source.matchAll(/["']cairnly-runtime-bindings(\/[^"']*)?["']/g)].map((m) => m[0]);
  assert.deepEqual(
    offenders,
    [],
    `standalone bundle must inline every bindings specifier; found: ${[...new Set(offenders)].join(', ')}`,
  );
});

test('standalone bundle runs from an isolated directory (no node_modules fallback)', { skip: !existsSync(join(CLI_ROOT, 'dist', 'standalone', 'index.js')) ? 'run node cli/build.mjs --standalone first' : false }, () => {
  const isolated = mkdtempSync(join(tmpdir(), 'cairnly-cli-standalone-'));
  try {
    // Copy ONLY the packaged files — no node_modules, no package.json.
    cpSync(join(CLI_ROOT, 'dist', 'standalone'), isolated, { recursive: true });
    // --version exercises module loading + the whole import graph; a bare
    // specifier anywhere in it fails with ERR_MODULE_NOT_FOUND here.
    const out = execFileSync('node', ['index.js', '--version'], { cwd: isolated, encoding: 'utf8' });
    assert.match(out.trim(), /^\d+\.\d+\.\d+/);
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
});

test('standalone bundle reports the cli package version in isolated (packaged-app) conditions', { skip: !existsSync(join(CLI_ROOT, 'dist', 'standalone', 'index.js')) ? 'run node cli/build.mjs --standalone first' : false }, () => {
  // The packaged Resources/cli/ directory ships only index.js + variant.json
  // — no package.json — so require('../package.json') fails there and the
  // version falls back to CAIRNLY_APP_VERSION, which build.mjs --standalone
  // bakes from cli/package.json. Without it the bundled CLI reports 0.1.0
  // and the runtime compat gate rejects every API call.
  const pkgVersion = JSON.parse(readFileSync(join(CLI_ROOT, 'package.json'), 'utf8')).version;
  const isolated = mkdtempSync(join(tmpdir(), 'cairnly-cli-standalone-ver-'));
  try {
    cpSync(join(CLI_ROOT, 'dist', 'standalone'), isolated, { recursive: true });
    const out = execFileSync('node', ['index.js', '--version'], { cwd: isolated, encoding: 'utf8' });
    assert.equal(
      out.trim(),
      pkgVersion,
      `bundled CLI must report the package version (${pkgVersion}), not the 0.1.0 fallback`,
    );
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
});

test('standalone build refuses a cli/runtime variant mismatch', () => {
  // build.mjs --standalone must fail-closed when cli/variant.json and
  // runtime/local_runtime/variant.json disagree: the bundled CLI drives the
  // packaged runtime, and a variant mismatch is a hard runtime-start failure
  // ("Runtime launcher variant does not match the client."). The release flow
  // writes both from one manifest, so only a stale/drifted tree can fail here.
  const runtimeVariantPath = join(CLI_ROOT, '..', 'runtime', 'local_runtime', 'variant.json');
  const runtimeVariant = JSON.parse(readFileSync(runtimeVariantPath, 'utf8'));
  const cliVariant = JSON.parse(readFileSync(join(CLI_ROOT, 'variant.json'), 'utf8'));
  if (runtimeVariant.variant === cliVariant.variant) {
    // Sanity: the happy path builds cleanly (guarded by the other tests).
    execFileSync('node', ['build.mjs', '--standalone'], { cwd: CLI_ROOT, stdio: 'pipe' });
    return;
  }
  assert.throws(
    () => execFileSync('node', ['build.mjs', '--standalone'], { cwd: CLI_ROOT, stdio: 'pipe' }),
    /variant mismatch/,
  );
});
