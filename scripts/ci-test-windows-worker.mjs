#!/usr/bin/env node
/** Runs inside a unique Windows job directory; never modifies an installed Cairnly. */
import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { runTestProcess } from './runtime-test-process.mjs';
import { isolatedRuntimeTestEnvironment } from './runtime-test-environment.mjs';

if (process.platform !== 'win32') throw new Error('This worker requires native Windows');
const root = process.cwd();
const config = JSON.parse(await readFile(resolve(process.argv[2]), 'utf8'));
if (!root.replaceAll('\\','/').endsWith('/' + config.runId) || !/^cairnly-ci-[a-f0-9]{8}-[a-f0-9]{8}$/.test(config.runId)) throw new Error('Invalid isolated job root');
const reports = join(root, 'reports');
const checkout = join(root, 'repo');
const stack = checkout;
await mkdir(reports, {recursive:true});
await mkdir(checkout);
await mkdir(join(root, 'temp'));
const env = isolatedRuntimeTestEnvironment(join(root, 'state'));
delete env.PYTHONHOME;
Object.assign(env, { TEMP: join(root,'temp'), TMP: join(root,'temp'),
  UV_CACHE_DIR: join(root,'cache/uv'), UV_PYTHON_INSTALL_DIR: join(root,'python'),
  npm_config_cache: join(root,'cache/npm'),
  PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', CI: '1' });
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), config.timeoutMs);
const result = { sha: config.sha, runId: config.runId, platform: process.platform, arch: process.arch,
  started: new Date().toISOString(), steps: [], completed: false, exitCode: 1 };
async function step(name, command, args, cwd = stack, timeoutMs = 1800000) {
  console.log(`[windows-ci] ${name}`);
  const outcome = await runTestProcess({ command, args, cwd, env, timeoutMs, signal: controller.signal,
    logPath: join(reports, `${name}.log`) });
  result.steps.push({ name, ...outcome });
  await writeFile(join(reports,'worker-summary.json'), JSON.stringify(result,null,2));
  return outcome.exitCode;
}
try {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node 22 or later is required');
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(join(root,'source.tar.gz'))) hash.update(bytes);
  result.archiveSha256 = hash.digest('hex');
  if (result.archiveSha256 !== config.archiveSha256) throw new Error('Source archive checksum mismatch');
  if (await step('extract', 'tar.exe', ['-xf', join(root,'source.tar.gz'), '-C', checkout], root, 120000)) throw new Error('Source extraction failed');
  const { stdout } = await promisify(execFile)(process.execPath, ['scripts/run-runtime-tests.mjs', '--list'], { cwd: stack, env, timeout: 30000 });
  const groups = JSON.parse(stdout);
  for (const group of config.groups) if (group !== 'all' && !Object.hasOwn(groups,group)) throw new Error(`Unknown test group: ${group}`);
  // corepack's .cmd shim cannot be spawned as an executable. Invoke its JS
  // entrypoint directly; it runs the pnpm version package.json pins.
  const corepack = join(dirname(process.execPath), 'node_modules/corepack/dist/corepack.js');
  await access(corepack);
  const setup = [
    ['pnpm-install', process.execPath, [corepack, 'pnpm', 'install', '--frozen-lockfile']],
    ['python-install', 'uv.exe', ['sync', '--project', 'apps/runtime', '--frozen', '--python', '3.12']],
    ['bindings-build', process.execPath, [join(stack,'node_modules/typescript/bin/tsc'), '-p', 'packages/runtime-bindings/tsconfig.json']],
  ];
  for (const [name, command, args] of setup) if (await step(name, command, args)) throw new Error(`Setup failed: ${name}`);
  result.exitCode = 0;
  for (const group of config.groups) {
    const code = await step(`tests-${group}`, process.execPath, ['scripts/run-runtime-tests.mjs', `--group=${group}`,
      `--workers=${config.workers}`, `--report-dir=${reports}`], stack, config.timeoutMs);
    if (code) result.exitCode = code;
    if (controller.signal.aborted) break;
  }
} catch (error) {
  result.exitCode = 1; result.error = String(error.stack || error); console.error(result.error);
} finally {
  clearTimeout(timer);
  result.completed = true; result.finished = new Date().toISOString();
  await writeFile(join(reports,'worker-summary.json'), JSON.stringify(result,null,2));
  process.exitCode = result.exitCode;
}
