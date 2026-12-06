import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
test('native Chromium fetches Runtime artifacts without being redirected to the repository UI', {
  timeout: 45_000,
  skip: process.env.CAIRNLY_RUN_STARTUP_E2E !== '1',
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-runtime-artifact-native-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bytes = 'isolated runtime artifact bytes';
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const seen: string[] = [];
  let origin = '';
  const manifest = {
    schemaVersion: 1, runtimeVersion: '1.2.3', packageVersion: '1.2.3', channel: 'latest',
    platforms: {}, artifactManifest: '',
  };
  const server = createServer((req, res) => {
    seen.push(`${req.url}:${req.headers['user-agent']}`);
    if (req.url === '/ui') {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<html><title>JFrog</title></html>');
    } else if (req.headers['user-agent']?.includes('Mozilla')) {
      res.writeHead(302, { location: '/ui' }).end();
    } else if (req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        ...manifest, platforms: { 'linux-x64': {
          path: 'linux-x64/runtime', url: `${origin}/runtime`, sha256, size: Buffer.byteLength(bytes),
        } },
      }));
    } else if (req.url === '/manifests/v3/uv/1.0.0.json') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        name: 'uv', version: '1.0.0', files: [{
          platform: 'linux', arch: 'x64', url: 'archives/uv.tar.gz', sha256, size: Buffer.byteLength(bytes),
        }],
      }));
    } else if (req.url === '/runtime' || req.url === '/archives/uv.tar.gz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(bytes);
    } else res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  origin = `http://127.0.0.1:${address.port}`;
  manifest.artifactManifest = `${origin}/manifest.json`;
  await writeFile(join(root, 'config.json'), JSON.stringify({ manifest, bytes, origin }));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [join(import.meta.dirname, 'fixtures/runtime-artifact-native.cjs'), root];
  if (process.platform === 'linux' && process.getuid?.() === 0) args.unshift('--no-sandbox');
  const child = spawn(require('electron'), args, {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const deadline = setTimeout(() => child.kill('SIGKILL'), 30_000);
  t.after(() => { clearTimeout(deadline); if (child.exitCode === null) child.kill('SIGKILL'); });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const code = await new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  assert.equal(code, 0, output);
  assert.match(output, /verified binary download passed/);
  assert.ok(seen.some(request => request.startsWith('/manifest.json:Cairnly-Runtime-Downloader/')));
  assert.ok(seen.some(request => request.startsWith('/runtime:Cairnly-Runtime-Downloader/')));
  assert.ok(seen.some(request => request.startsWith('/manifests/v3/uv/1.0.0.json:Cairnly-Runtime-Downloader/')));
  assert.ok(seen.some(request => request.startsWith('/archives/uv.tar.gz:Cairnly-Runtime-Downloader/')));
});
