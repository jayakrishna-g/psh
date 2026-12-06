import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { build as buildRenderer } from 'vite';
import { build as buildMain } from 'esbuild';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const desktop = fileURLToPath(new URL('../../', import.meta.url));
const fixtures = join(desktop, 'tests/e2e/fixtures');
const require = createRequire(import.meta.url);

test('native Electron SSH dialog closes without replacing its authenticated host process', {
  skip: !process.env.SSH_FIXTURE_INFO && !process.env.SSH_FIXTURE_LIBRARY, timeout: 90_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-ssh-dialog-'));
  let child: ReturnType<typeof spawn> | undefined;
  let server: ReturnType<typeof spawn> | undefined;
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
    }
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit'); server.kill('SIGTERM'); await exited;
    }
    await rm(root, { recursive: true, force: true });
  });
  await symlink(join(desktop, '../node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  console.log('SSH dialog: building renderer');
  await buildRenderer({
    configFile: false, root: desktop,
    resolve: { alias: { '@': join(desktop, 'src/renderer/src'), '@shared': join(desktop, 'src/shared') } },
    define: { 'process.env.NODE_ENV': '"test"' },
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: join(fixtures, 'ssh-dialog-renderer.tsx'), formats: ['iife'], name: 'SshDialog', fileName: () => 'renderer.js' },
      rollupOptions: { output: { assetFileNames: (asset) => asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]' } },
    },
    plugins: [tailwindcss(), react()], logLevel: 'warn',
  });
  for (const [entry, output] of [['ssh-dialog-electron.ts', 'main.cjs'], ['ssh-dialog-preload.ts', 'preload.cjs']]) {
    console.log(`SSH dialog: building ${entry}`);
    await buildMain({ entryPoints: [join(fixtures, entry)], outfile: join(root, output), bundle: true,
      platform: 'node', format: 'cjs', external: ['electron', 'node-pty'], logLevel: 'silent',
      define: { 'import.meta.url': JSON.stringify(pathToFileURL(join(desktop, 'package.json')).href) },
    });
  }
  await writeFile(join(root, 'index.html'), '<!doctype html><html><head><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
  if (!env.SSH_FIXTURE_INFO) {
    env.SSH_FIXTURE_INFO = join(root, 'connection.json');
    server = spawn(process.execPath, [join(desktop, 'tests/fixtures/ssh-password-server.mjs')], {
      env: { ...env, SSH_FIXTURE_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.once('exit', (code) => reject(new Error(`SSH fixture exited before listening: ${code}`)));
      server!.stdout!.once('data', (chunk) => /listening/.test(String(chunk)) ? resolve() : reject(new Error('SSH fixture did not start')));
    });
  }
  console.log('SSH dialog: launching Electron');
  child = spawn(require('electron') as string, [join(root, 'main.cjs'), root,
    ...(process.platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : [])],
  { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.on('data', (chunk) => { output += chunk; });
  child.stderr!.on('data', (chunk) => { output += chunk; });
  child.stderr!.on('data', (chunk) => process.stderr.write(chunk));
  const timer = setTimeout(() => child?.kill('SIGKILL'), 45_000);
  t.after(() => clearTimeout(timer));
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
  assert.match(output, /"ok":true/);
  t.diagnostic(output.split('\n').filter((line) => line.includes('"ok":true')).join('\n'));
});
