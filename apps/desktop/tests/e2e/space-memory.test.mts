import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import type { BrowserWindow } from 'electron';

const desktop = new URL('../../', import.meta.url);
const require = createRequire(import.meta.url);

// Serialized into the isolated Electron main process. All assertions exercise
// the real nested docks, navigation owner, Memory portal and cached queries.
async function checkMemoryUI(win: BrowserWindow, nativeRequire: NodeRequire) {
  const assert = nativeRequire('node:assert/strict');
  const errors: string[] = [];
  win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
  const read = async (code: string) => {
    try { return await win.webContents.executeJavaScript(code, true); }
    catch (error) { console.error(code, errors.join('\n')); throw error; }
  };
  const settle = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const wait = async (code: string) => {
    const end = Date.now() + 10000;
    while (!await read(code)) {
      assert.ok(Date.now() < end, code + '\n' + errors.join('\n') + '\n' + await read('document.body.textContent.slice(-2500)'));
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const counts = () => read('({ index: window.chatRecovery.requests.filter(url => url.endsWith("/memory")).length, file: window.chatRecovery.requests.filter(url => url.includes("/memory/")).length })');
  const invalidate = async () => { await read('window.chatRecovery.invalidateMemory()'); await settle(); };
  const doc = 'document.querySelector("[data-secondary-content=memory]")';
  const memory = 'window.chatRecovery.memoryDock().getPanel("tool-memory")';
  const visible = '(' + memory + '?.api.isVisible === true)';
  const sidebarView = 'document.querySelector("[data-side-panel]")?.dataset.secondarySidebarView';
  await wait(doc + '?.textContent.includes("remote.test MEMORY.md content")');
  await read(doc + '.querySelector("a").click()');
  await wait(doc + '?.textContent.includes("remote.test note.md content")');
  await wait(visible);
  await read('window.savedMemoryOutlet = ' + doc + '; window.savedDraft = document.querySelector("textarea"); window.savedDraft.value = "Unsaved chat draft"');
  const initial = await counts();
  assert.ok(initial.index > 0 && initial.file >= 2);

  // A tab with nothing to navigate takes the whole panel: the sidebar goes, and
  // its Memory tree with it, while the open document stays mounted.
  await read('window.chatRecovery.showTool("todo")');
  await wait('!' + visible);
  await wait(sidebarView + ' === "none"');
  await wait('document.querySelector("[data-secondary-navigation=memory]")?.hidden === true');
  await settle();
  const hiddenFile = await counts();
  await invalidate();
  assert.deepEqual(await counts(), hiddenFile, 'A Memory tree whose sidebar is not shown reads nothing');
  // Dockview detaches inactive tab elements without unmounting their React owner.
  assert.equal(await read('window.savedMemoryOutlet.textContent.includes("remote.test note.md content")'), true, 'Changing tabs retains the selected document');
  await read('new Promise(resolve => setTimeout(resolve, 5300))');
  assert.deepEqual(await counts(), hiddenFile, 'Nor does the real polling interval read it');

  // Both Memory consumers are hidden: the tab in view has no navigator.
  const hiddenAll = await counts();
  await invalidate();
  await read('new Promise(resolve => setTimeout(resolve, 5300))');
  assert.deepEqual(await counts(), hiddenAll, 'Hidden Memory must ignore invalidation and its real polling interval');

  // The Memory tab brings its own navigator back beside the document.
  await read(memory + '.api.setActive()');
  await wait(visible);
  await wait(sidebarView + ' === "memory"');
  await wait(doc + '?.textContent.includes("remote.test note.md content")');
  await settle();
  const revealed = await counts();
  assert.ok(revealed.index > hiddenAll.index && revealed.file > hiddenAll.file, 'A visible document refreshes data and the index used to validate its path');
  assert.equal(await read(doc + ' === window.savedMemoryOutlet'), true);
  await invalidate();
  const documentOnly = await counts();
  assert.ok(documentOnly.index > revealed.index && documentOnly.file > revealed.file);

  await read('window.chatRecovery.memoryHost().setVisible(false)');
  await settle();
  const collapsed = await counts();
  await invalidate();
  assert.deepEqual(await counts(), collapsed, 'Collapsing the tools shell pauses its Memory reads');
  await read('window.chatRecovery.memoryHost().setVisible(true)');
  await wait(visible);
  await settle();
  await invalidate();
  assert.ok((await counts()).file > collapsed.file, 'Reopening tools resumes the selected note');

  await read('window.chatRecovery.primaryVisible(false)');
  await settle();
  const outerHidden = await counts();
  await invalidate();
  assert.deepEqual(await counts(), outerHidden, 'Outer Space/chat visibility also gates the nested Memory owner');
  await read('window.chatRecovery.primaryVisible(true)');
  await settle();
  await invalidate();
  assert.ok((await counts()).file > outerHidden.file);
  assert.equal(await read(doc + ' === window.savedMemoryOutlet'), true);
  assert.equal(await read('document.querySelector("textarea") === window.savedDraft && window.savedDraft.value === "Unsaved chat draft"'), true);

  // A reconnect while Memory is hidden may reuse its cache, but must not start
  // reads until a consumer becomes visible. It then resolves the new endpoint.
  await read('window.chatRecovery.showTool("todo")');
  await wait('!' + visible);
  await settle();
  const beforeReconnect = await counts();
  await read('window.chatRecovery.disconnect()');
  await settle();
  assert.equal(await read('window.savedMemoryOutlet.textContent.includes("remote.test note.md content")'), true);
  await read('window.chatRecovery.replaceEndpoint("http://reconnected-memory.test")');
  await settle();
  await invalidate();
  assert.deepEqual(await counts(), beforeReconnect, 'A hidden Memory owner must not fetch when its Space reconnects');
  await read(memory + '.api.setActive()');
  await wait(doc + '?.textContent.includes("reconnected-memory.test note.md content")');
  assert.equal(await read(doc + ' === window.savedMemoryOutlet'), true);
  await read(memory + '.api.close()');
  await wait('!' + doc);
  // Its tree goes with it: the tab left in view has no navigator.
  await wait(sidebarView + ' === "none"');
  await settle();
  const closed = await counts();
  await invalidate();
  assert.deepEqual(await counts(), closed, 'Closing the document with its tree hidden leaves no active Memory reads');
  await read('window.chatRecovery.showTool("memory")');
  await wait(doc + '?.textContent.includes("reconnected-memory.test note.md content")');
  assert.equal(await read('window.savedMemoryOutlet.isConnected'), false, 'A closed tab releases its old portal');
  assert.deepEqual(await read('window.chatRecovery.unexpectedRequests'), []);
  assert.deepEqual(errors, []);
}

test('Memory retains its note while nested workbench visibility gates requests', { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-space-memory-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' }, worker: { format: 'es' },
    plugins: [tailwindcss(), { name: 'space-memory-transport', enforce: 'pre', resolveId(id, importer) {
      if (/\/desktop-stream-manager(?:\.ts)?$/.test(id) && !importer?.endsWith('/chat-recovery-transport.ts')) return fileURLToPath(new URL('./fixtures/chat-recovery-transport.ts', import.meta.url));
    } }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/chat-recovery-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'SpaceMemoryTest', fileName: () => 'renderer.js' },
      rollupOptions: { output: { inlineDynamicImports: true, assetFileNames: asset => asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]' } },
    },
  });
  const html = join(root, 'index.html');
  await writeFile(html, '<!doctype html><html class="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
  const script = [
    'const { app, BrowserWindow, session } = require("electron");',
    'app.setPath("userData", ' + JSON.stringify(join(root, 'profile')) + '); app.disableHardwareAcceleration();',
    'app.whenReady().then(async () => {',
    'session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !["file:", "data:"].includes(new URL(details.url).protocol) }));',
    'const win = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: { backgroundThrottling: false } });',
    // Subscribe before loading the renderer so startup errors are not lost.
    'const __name = (value, name) => Object.defineProperty(value, "name", { value: name, configurable: true });',
    'const checks = (' + checkMemoryUI.toString() + ')(win, require); checks.catch(() => {});',
    'await win.loadFile(' + JSON.stringify(html) + ', { hash: "memory" });',
    'await checks; console.log("SPACE_MEMORY_OK"); app.quit();',
    '}).catch(error => { console.error(error); app.exit(1); });',
  ].join('\n');
  new Script(script);
  await writeFile(join(root, 'main.cjs'), script);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout?.on('data', value => { output += value; }); child.stderr?.on('data', value => { output += value; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output); assert.match(output, /SPACE_MEMORY_OK/);
});
