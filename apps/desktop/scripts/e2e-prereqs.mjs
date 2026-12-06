#!/usr/bin/env node
/**
 * E2E driver: runs the prereqs orchestrator against a fresh CAIRNLY_RUNTIME_HOME
 * and walks through the full install flow (uv → python → node → git → runtime).
 *
 * Use:  CAIRNLY_RUNTIME_HOME=/tmp/cairnly-e2e/cairnly-runtime node scripts/e2e-prereqs.mjs
 *
 * Exits 0 on full success, prints inventory + lib/ contents at the end.
 * Downloads binaries from ARTIFACT_BASE_URL and the runtime daemon from the
 * configured PyPI index — make sure the network is up.
 */

import { readFileSync, existsSync, readdirSync, statSync, lstatSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.CAIRNLY_RUNTIME_HOME;
if (!home) {
  console.error('CAIRNLY_RUNTIME_HOME must be set');
  process.exit(2);
}

// Load infra.env into process.env so ARTIFACT_BASE_URL, CAIRNLY_RUNTIME_PYPI_INDEX_URL etc. are visible.
const repoRoot = join(import.meta.dirname, '..', '..', '..');
const infraEnv = join(repoRoot, 'infra.env');
if (existsSync(infraEnv)) {
  for (const line of readFileSync(infraEnv, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

console.log(`[e2e] CAIRNLY_RUNTIME_HOME=${home}`);
console.log(`[e2e] ARTIFACT_BASE_URL=${process.env.ARTIFACT_BASE_URL ?? '(unset)'}`);
console.log(`[e2e] CAIRNLY_RUNTIME_PYPI_INDEX_URL=${process.env.CAIRNLY_RUNTIME_PYPI_INDEX_URL ?? '(unset)'}`);

// Use the built JS — out/main is what electron-builder ships.
const desktopRoot = join(import.meta.dirname, '..');
const orchestratorMod = await import(join(desktopRoot, 'out/main/index.js')).catch(() => null);

// Built bundle is too tightly entangled with Electron — instead, drive the
// providers through tsx so we run the same code paths Electron will hit.
const { runtimeHomePaths, exportEnvForChildren, rebuildLibAggregator, DEFAULT_RESOLVERS } =
  await import('../src/main/prereqs/runtime-home.ts');
const { Inventory } = await import('../src/main/prereqs/inventory.ts');
const { uvPrereq } = await import('../src/main/services/onboarding/services/prereqs/uv.ts');
const { nodePrereq } = await import('../src/main/services/onboarding/services/prereqs/node.ts');
const { gitPrereq } = await import('../src/main/services/onboarding/services/prereqs/git.ts');
const { pythonPrereq } = await import('../src/main/services/onboarding/services/prereqs/python.ts');
const { runtimePrereq } = await import('../src/main/services/onboarding/services/prereqs/runtime.ts');

exportEnvForChildren();
const paths = runtimeHomePaths();
const ctx = { runtimeRoot: paths.home, platform: process.platform };

const t0 = Date.now();
async function step(provider) {
  const tStart = Date.now();
  process.stdout.write(`[${provider.id}] detect... `);
  const detect = await provider.detect(ctx);
  console.log(`status=${detect.status}${detect.version ? ` v${detect.version}` : ''}`);
  if (detect.status === 'ok') return { id: provider.id, ok: true, ms: Date.now() - tStart, action: 'skip' };
  if (!provider.canInstall) {
    console.log(`[${provider.id}] cannot auto-install — ${detect.guidance}`);
    return { id: provider.id, ok: false, ms: Date.now() - tStart, action: 'manual' };
  }
  console.log(`[${provider.id}] installing...`);
  const result = await provider.install(ctx);
  const reDetect = await provider.detect(ctx);
  const ms = Date.now() - tStart;
  console.log(`[${provider.id}] install ok=${result.ok} reDetect=${reDetect.status}  (${ms} ms)`);
  if (!result.ok) console.log(`[${provider.id}]   message: ${result.message}`);
  return { id: provider.id, ok: result.ok && reDetect.status === 'ok', ms, action: 'install', message: result.message };
}

const results = [];
for (const provider of [uvPrereq, pythonPrereq, nodePrereq, gitPrereq, runtimePrereq]) {
  const r = await step(provider);
  results.push(r);
  if (!r.ok) {
    console.log(`\n[e2e] STOP — ${provider.id} did not reach ok.`);
    break;
  }
}

const totalMs = Date.now() - t0;
console.log('\n──── summary ────');
for (const r of results) {
  console.log(`  ${r.ok ? '✓' : '✗'} ${r.id.padEnd(8)} ${r.action.padEnd(8)} ${String(r.ms).padStart(6)} ms`);
}
console.log(`  total: ${totalMs} ms`);

// Rebuild aggregator one final time and dump state.
const inv = Inventory.atRuntimeHome(paths.home);
await rebuildLibAggregator(inv, DEFAULT_RESOLVERS);

console.log('\n──── inventory ────');
const snapshot = await inv.read();
console.log(JSON.stringify(snapshot, null, 2));

console.log('\n──── lib/ aggregator ────');
const libDir = paths.libDir;
if (existsSync(libDir)) {
  for (const file of readdirSync(libDir).sort()) {
    const full = join(libDir, file);
    const lst = lstatSync(full);
    if (lst.isSymbolicLink()) {
      const tgt = readlinkSync(full);
      const tgtExists = existsSync(full);
      console.log(`  ${file.padEnd(20)} → ${tgt}${tgtExists ? '' : '  (BROKEN)'}`);
    } else {
      console.log(`  ${file.padEnd(20)}  (regular file, ${statSync(full).size} bytes)`);
    }
  }
}

console.log('\n──── tools/ ────');
const toolsDir = paths.toolsDir;
if (existsSync(toolsDir)) {
  for (const file of readdirSync(toolsDir)) {
    console.log(`  ${file}`);
  }
}

const allOk = results.every((r) => r.ok);
process.exit(allOk ? 0 : 1);
