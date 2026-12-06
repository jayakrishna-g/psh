import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const desktop = new URL('../../', import.meta.url);
const runtime = new URL('../../../runtime/', import.meta.url);
const fixtures = new URL('./fixtures/', import.meta.url);
const require = createRequire(import.meta.url);

test('real Desktop UI hands foreground processes to Runtime background ownership', {
  timeout: 360_000, skip: process.platform === 'win32' && 'The native fixture requires a POSIX shell',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-execute-handoff-'));
  const children: ReturnType<typeof spawn>[] = [];
  const deadlines: NodeJS.Timeout[] = [];
  t.after(async () => {
    deadlines.forEach(clearTimeout);
    for (const child of children.reverse()) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        const fallback = setTimeout(() => child.kill('SIGKILL'), 5000);
        await exited;
        clearTimeout(fallback);
      }
    }
    await rm(root, { recursive: true, force: true });
  });
  const server = spawn(
    process.env.CAIRNLY_RUNTIME_PYTHON ?? fileURLToPath(new URL('.venv/bin/python', runtime)),
    ['-u', 'tests/integration/execute_handoff_fixture.py'], {
      cwd: fileURLToPath(runtime), stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LOAD_INFRA_ENV: '0', PYTHONPATH: '.:../../packages/cairnly-sdk', CAIRNLY_EXECUTE_TEST_ROOT: root },
    },
  );
  children.push(server);
  let logs = '';
  let port: number;
  const ready = new Promise<number>((resolve, reject) => {
    server.stdout!.on('data', data => {
      logs += data;
      const match = logs.match(/\{"ready": true, "port": (\d+)\}/);
      if (match) resolve(Number(match[1]));
    });
    server.stderr!.on('data', data => { logs += data; });
    server.once('error', reject);
    server.once('exit', code => reject(new Error(`Runtime exited ${code}: ${logs}`)));
    deadlines.push(setTimeout(() => reject(new Error(`Runtime did not start: ${logs}`)), 15_000));
  });
  port = await ready;
  const runtimeUrl = `http://127.0.0.1:${port}`;
  await build({
    configFile: false, root: fileURLToPath(desktop),
    resolve: { alias: {
      '@': fileURLToPath(new URL('src/renderer/src/', desktop)),
      '@shared': fileURLToPath(new URL('src/shared/', desktop)),
    } },
    define: { 'process.env.NODE_ENV': '"test"' },
    worker: { format: 'es' },
    build: {
      outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('execute-handoff-renderer.tsx', fixtures)),
        formats: ['es'], fileName: () => 'renderer.js' },
      rollupOptions: { output: {
        inlineDynamicImports: true,
        assetFileNames: asset => asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]',
        // Stub the Electron host boundary only. Socket transport, registry,
        // state reducers and components connect to the real isolated Runtime.
        banner: `window.executeTestRuntimeUrl = ${JSON.stringify(runtimeUrl)};
          window.electronAPI = {
            onHostMessage: listener => {
              listener({ type: 'statePatch', patch: { workspaceRuntimeUrls: { ws1: ${JSON.stringify(runtimeUrl)} } } });
              return () => {};
            },
            onDesktopState: () => () => {},
            onPtyStatus: () => () => {},
            ptyList: async workspaceId => {
              if (workspaceId !== 'ws1') throw new Error('Unexpected PTY workspace: ' + workspaceId);
              return [];
            },
            sendMessage: message => { if (message.type !== 'ready') throw new Error('Unexpected host request: ' + message.type); },
          };`,
      } },
    },
    plugins: [tailwindcss(), react()], logLevel: 'warn',
  });
  await writeFile(join(root, 'index.html'), `<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="renderer.css"></head>
    <body><div id="root" style="width:100%;padding:12px;box-sizing:border-box"></div><script type="module" src="renderer.js"></script></body></html>`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const electron = spawn(require('electron') as string,
    [fileURLToPath(new URL('execute-handoff-electron.cjs', fixtures)), root, runtimeUrl],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(electron);
  let output = '';
  electron.stdout!.on('data', data => { output += data; });
  electron.stderr!.on('data', data => { output += data; });
  deadlines.push(setTimeout(() => electron.kill('SIGKILL'), 180_000));
  const [code, signal] = await once(electron, 'exit');
  assert.equal(code, 0, `${output}\nRuntime:\n${logs}\nElectron signal: ${signal}`);
  assert.match(output, /"ok":true/);
});
