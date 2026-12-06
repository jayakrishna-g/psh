import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
test('native Desktop HTTP preserves credentials, redirects, streaming and cancellation contracts', {
  timeout: 45_000,
  skip: process.env.CAIRNLY_RUN_HTTP_NATIVE_E2E !== '1',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-http-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const args = [join(import.meta.dirname, 'fixtures/http-egress-native.cjs'), root];
  if (process.platform === 'linux' && process.getuid?.() === 0) args.unshift('--no-sandbox');
  const child = spawn(require('electron'), args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 35_000);
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill('SIGKILL'); });
  const code = await new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  assert.equal(code, 0, output);
  assert.match(output, /streaming and cancellation passed/);
});
