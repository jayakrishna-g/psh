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
const require = createRequire(import.meta.url);

test('Files keeps its rendered tree through failed refresh and offers recovery without an empty-state flash', { timeout: 90_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-space-files-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => { if (child && child.exitCode === null) child.kill('SIGKILL'); await rm(root, { recursive: true, force: true }); });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' }, worker: { format: 'es' },
    plugins: [tailwindcss(), { name: 'files-fixture-transport', enforce: 'pre', resolveId(id, importer) {
      if (/\/desktop-stream-manager(?:\.ts)?$/.test(id) && !importer?.endsWith('/chat-recovery-transport.ts')) return fileURLToPath(new URL('./fixtures/chat-recovery-transport.ts', import.meta.url));
    } }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/chat-recovery-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'FilesRecoveryTest', fileName: () => 'renderer.js' },
      rollupOptions: { output: { inlineDynamicImports: true, assetFileNames: asset => asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]' } },
    },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html class="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
  await writeFile(join(root, 'main.cjs'), `
    const { app, BrowserWindow, session } = require('electron');
    const assert = require('node:assert/strict');
    app.setPath('userData', ${JSON.stringify(join(root, 'profile'))}); app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !['file:', 'data:'].includes(new URL(details.url).protocol) }));
      const win = new BrowserWindow({ show: false, width: 900, height: 650, webPreferences: { backgroundThrottling: false } });
      const errors = [];
      win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
      const read = code => win.webContents.executeJavaScript(code, true);
      const settle = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const wait = async code => { const end = Date.now() + 10000; while (!await read(code)) {
        assert.ok(Date.now() < end, code + '\\n' + errors.join('\\n') + '\\n' + await read('document.body.innerText')); await new Promise(r => setTimeout(r, 25));
      } };
      await win.loadFile(${JSON.stringify(join(root, 'index.html'))}, { hash: 'files' });
      await read('window.fileRow = path => { const roots = [document]; while (roots.length) { const root = roots.shift(); const row = Array.from(root.querySelectorAll("[data-item-path]")).find(e => e.getAttribute("data-item-path") === path); if (row) return row; roots.push(...Array.from(root.querySelectorAll("*")).flatMap(e => e.shadowRoot ? [e.shadowRoot] : [])); } return null; }; void 0;');
      await wait('!!window.fileRow("retained.ts") && window.chatRecovery.pendingQueries() === 0');
      await read('window.chatRecovery.fileListing(true); void window.chatRecovery.refreshFiles()');
      await wait('!!document.querySelector("[role=status]") && window.chatRecovery.pendingQueries() === 0');
      assert.equal(await read('!!window.fileRow("retained.ts")'), true, 'A failed background refresh cannot replace cached rows with an error-only panel');
      assert.equal(await read('document.body.innerText.includes("No files found")'), false, 'A failed read is not an empty workspace');
      const retry = 'Array.from(document.querySelectorAll("button")).find(e => e.textContent.includes("Retry"))';
      assert.equal(await read(retry + '.disabled'), false);
      await read('window.chatRecovery.fileListing(false, "recovered.ts"); ' + retry + '.click()');
      await wait('!!window.fileRow("recovered.ts") && !document.querySelector("[role=status]")');
      assert.equal(await read('!!window.fileRow("retained.ts")'), false, 'A successful retry replaces stale rows with the current directory listing');
      assert.equal(await read('window.chatRecovery.fileListingRequests.every(request => request.scope.workspaceId === "remote-project" && request.path === "")'), true, 'Refresh and retry stay with their owning machine project');
      assert.deepEqual(errors, []);
      assert.deepEqual(await read('window.chatRecovery.unexpectedRequests'), []);
      console.log('SPACE_FILES_OK'); app.quit();
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout?.on('data', value => { output += value; }); child.stderr?.on('data', value => { output += value; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output); assert.match(output, /SPACE_FILES_OK/);
});
