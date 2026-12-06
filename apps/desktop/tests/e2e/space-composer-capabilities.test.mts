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
test('retained composer models preserve explicit submission choices without authorizing cached defaults', { timeout: 90_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-composer-capabilities-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => { if (child && child.exitCode === null) child.kill('SIGKILL'); await rm(root, { recursive: true, force: true }); });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' }, worker: { format: 'es' },
    plugins: [tailwindcss(), { name: 'composer-transport', enforce: 'pre', resolveId(id, importer) {
      if (/\/desktop-stream-manager(?:\.ts)?$/.test(id) && !importer?.endsWith('/chat-recovery-transport.ts')) return fileURLToPath(new URL('./fixtures/chat-recovery-transport.ts', import.meta.url));
    } }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/chat-recovery-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'ComposerTest', fileName: () => 'renderer.js' },
      rollupOptions: { output: { inlineDynamicImports: true, assetFileNames: asset => asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]' } },
    },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html class="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
  await writeFile(join(root, 'main.cjs'), `
    const { app, BrowserWindow, session } = require('electron'); const assert = require('node:assert/strict');
    app.setPath('userData', ${JSON.stringify(join(root, 'profile'))}); app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !['file:', 'data:'].includes(new URL(details.url).protocol) }));
      const win = new BrowserWindow({ show: false, width: 1000, height: 700, webPreferences: { backgroundThrottling: false } });
      const errors = []; win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
      const read = code => win.webContents.executeJavaScript(code, true);
      const wait = async code => { const end = Date.now() + 10000; while (!await read(code)) { assert.ok(Date.now() < end, code + '\\n' + errors.join('\\n')); await new Promise(r => setTimeout(r, 25)); } };
      const settle = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const send = 'document.querySelector(".cairnly-chat-composer-send")';
      await win.loadFile(${JSON.stringify(join(root, 'index.html'))}, { hash: 'composer-capabilities' });
      await wait('!!document.querySelector(".cairnly-chat-composer")');
      await settle();
      assert.deepEqual(await read('window.chatRecovery.preferenceChanges'), [], 'Cached models cannot rewrite saved model or effort preferences');
      await read('window.chatRecovery.setDraft("remote-project", "  Use my saved model  ", "capability-chat")');
      await wait('document.querySelector("[contenteditable=true]")?.textContent.includes("Use my saved model") && !' + send + '.disabled');
      await read(send + '.click()');
      await wait('window.chatRecovery.submissions.length === 1');
      assert.deepEqual(await read('window.chatRecovery.submissions[0]'), { text: '  Use my saved model  ', preferences: {
        mode: 'edit', llm_id: 'saved-model', thinking_level: 'high', extra_tool_server_ids: [], disabled_mcp_server_ids: [],
      } }, 'Sending during catalogue verification must preserve the explicit saved model and effort, not a cached fallback');
      assert.deepEqual(await read('window.chatRecovery.preferenceChanges'), [], 'Submission cannot persist a cached replacement model');
      const modelPicker = 'Array.from(document.querySelectorAll("button")).find(button => button.getAttribute("aria-label") === "Select model")';
      assert.match(await read(modelPicker + '.textContent'), /saved-model.*High/, 'The picker must display the saved model and effort actually submitted, even when absent from cached metadata');
      await read('window.chatRecovery.clearModel()'); await settle();
      assert.ok(await read(modelPicker + '.textContent.includes("Select model")'), 'No saved choice must not look like a cached model has been selected');
      await read(send + '.click()'); await settle();
      assert.equal(await read('window.chatRecovery.submissions.length'), 1, 'A cache cannot supply a default model for a new selection');
      assert.ok(await read('document.querySelector("[contenteditable=true]").textContent.includes("Use my saved model")'), 'Rejected submission preserves the draft');
      const modelWarning = 'document.querySelector(".cairnly-chat-composer [role=alert]")';
      await wait(modelWarning + '?.textContent.includes("Select a model")');
      assert.equal(await read(modelWarning + '.getAttribute("aria-live")'), 'polite', 'Missing model guidance is announced without interrupting the user');
      const warningLayout = await read('({ warning: ' + modelWarning + '.getBoundingClientRect().toJSON(), model: ' + modelPicker + '.getBoundingClientRect().toJSON(), editor: document.querySelector("[contenteditable=true]").getBoundingClientRect().toJSON() })');
      assert.ok(warningLayout.warning.width > 0 && warningLayout.warning.height > 0, 'The missing model explanation is visible');
      assert.ok(warningLayout.warning.top >= warningLayout.editor.bottom, 'The explanation stays in the controls below the draft');
      assert.ok(Math.abs(warningLayout.warning.top - warningLayout.model.top) < 16, 'Model guidance sits beside the model picker, not in a detached banner');
      assert.equal(await read('document.querySelectorAll("[data-sonner-toast]").length'), 0, 'A missing model does not create a global error toast');
      await read('window.chatRecovery.verifyModels(true)');
      await wait('window.chatRecovery.preferenceChanges.some(p => p.llm_id === "cached-model" && p.thinking_level === "low")');
      assert.match(await read(modelPicker + '.textContent'), /Cached model.*Low/, 'After verification the picker and submission use the authoritative catalogue');
      await wait('!' + modelWarning);
      await read(send + '.click()'); await wait('window.chatRecovery.submissions.length === 2');
      assert.equal(await read('window.chatRecovery.submissions[1].preferences.llm_id'), 'cached-model');
      assert.equal(await read('window.chatRecovery.submissions[1].preferences.thinking_level'), 'low');
      assert.deepEqual(errors, []); console.log('COMPOSER_CAPABILITIES_OK'); app.quit();
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout?.on('data', value => { output += value; }); child.stderr?.on('data', value => { output += value; });
  const [code] = await once(child, 'exit'); assert.equal(code, 0, output); assert.match(output, /COMPOSER_CAPABILITIES_OK/);
});
