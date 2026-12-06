import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, delimiter } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { runRuntimeSmoke } from '../../../scripts/tests/helpers/runtime-smoke.mjs';

const require = createRequire(import.meta.url);
const { buildRuntimeAuthRenderer } = require('./fixtures/runtime-auth-renderer.cjs');
const desktopRoot = resolve(import.meta.dirname, '..');
const runtimeRoot = resolve(desktopRoot, '../runtime');

test('native renderer authenticates after browser login and runtime restart', {
  timeout: 180_000,
  skip: process.env.CAIRNLY_RUN_DESKTOP_AUTH_E2E !== '1' ? 'set CAIRNLY_RUN_DESKTOP_AUTH_E2E=1 for native Electron and Runtime' : false,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-native-auth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'renderer.js'), await buildRuntimeAuthRenderer());
  await writeFile(join(root, 'index.html'), '<!doctype html><script src="renderer.js"></script>');
  await build({ entryPoints: [join(desktopRoot, 'src/preload/index.ts')],
    outfile: join(root, 'preload.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
  const phases: string[] = [];
  await runRuntimeSmoke({
    command: join(runtimeRoot, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
    args: ['-m', 'local_runtime'],
    env: { ...process.env, PYTHONPATH: [runtimeRoot, resolve(desktopRoot, '../../packages/cairnly-sdk')].join(delimiter) },
    verifyClient: async (endpoint: { phase: string }) => {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(require('electron'), [join(import.meta.dirname, 'fixtures/runtime-auth-native.cjs'), root], {
        cwd: desktopRoot, env, stdio: ['pipe', 'pipe', 'pipe'],
      });
      const deadline = setTimeout(() => child.kill('SIGKILL'), 30_000);
      let output = '';
      child.stdout.on('data', data => { output += data; });
      child.stderr.on('data', data => { output += data; });
      child.stdin.end(JSON.stringify(endpoint));
      try {
        const code = await new Promise((resolveExit, reject) => {
          child.once('error', reject);
          child.once('close', resolveExit);
        });
        assert.equal(code, 0, output);
        assert.match(output, /Native renderer HTTP and Socket.IO authenticated/);
        phases.push(endpoint.phase);
      } finally {
        clearTimeout(deadline);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    },
  });
  assert.deepEqual(phases, ['login', 'restart']);
});
