import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const desktop = new URL('../../', import.meta.url);
const require = createRequire(import.meta.url);
test('installed capabilities retain safe Space-owned presentation without authorizing cached actions', { timeout: 90_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-space-inventory-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => { if (child && child.exitCode === null) child.kill('SIGKILL'); await rm(root, { recursive: true, force: true }); });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [tailwindcss(), { name: 'inventory-fixture-host', enforce: 'pre', resolveId(id) {
      if (id.endsWith('/host-state-provider')) return '\0inventory-host';
      if (id.endsWith('/desktop-stream-manager')) return '\0inventory-stream';
    }, load(id) {
      if (id === '\0inventory-host') return 'import { useSyncExternalStore } from "react"; export const useUser = () => { const id = useSyncExternalStore(window.inventoryTest.subscribeHost, window.inventoryTest.account); return id ? { id } : null; }; export const getHostStateSnapshot = () => window.inventoryTest.host(); export const useRuntimeUrl = () => "http://local.test"; export const useRuntimeStatus = () => "ready"; export const useRuntimeError = () => null;';
      if (id === '\0inventory-stream') return 'export const desktopStreamRegistry = { updateHostEndpoint() {} };';
    } }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/space-installed-capabilities-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'InventoryTest', fileName: () => 'renderer.js' },
      rollupOptions: { output: { assetFileNames: asset => asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]' } },
    },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html class="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
  await writeFile(join(root, 'main.cjs'), `
    const { app, BrowserWindow, session } = require('electron'); const assert = require('node:assert/strict');
    const fs = require('node:fs/promises');
    app.setPath('userData', ${JSON.stringify(join(root, 'profile'))}); app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !['file:', 'data:'].includes(new URL(details.url).protocol) }));
      const win = new BrowserWindow({ show: false, width: 1000, height: 900, webPreferences: { backgroundThrottling: false } });
      const errors = []; win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
      const read = code => win.webContents.executeJavaScript(code, true);
      const wait = async code => { const end = Date.now() + 8000; while (!await read(code)) { if (Date.now() >= end) console.error(await read('JSON.stringify({ cache: window.inventoryTest.cache(), body: document.body.textContent })')); assert.ok(Date.now() < end, code + '\\n' + errors.join('\\n')); await new Promise(resolve => setTimeout(resolve, 20)); } };
      const settle = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const text = (panel, field) => 'document.querySelector(' + JSON.stringify('[data-panel=' + panel + '] [data-' + field + ']') + ')?.textContent';
      const click = (panel, label) => read('Array.from(document.querySelectorAll(' + JSON.stringify('[data-panel=' + panel + '] button') + ')).find(e => e.textContent === ' + JSON.stringify(label) + ').click()');
      const visible = async (panel, label) => { for (const field of ['servers', 'skills', 'prompts']) assert.ok((await read(text(panel, field))).includes(label), panel + '/' + field + ' belongs to ' + label); };
      const readOnly = async () => { assert.equal(await read(text('retained', 'ready')), 'false'); for (const field of ['selectable-skills', 'selectable-prompts']) assert.equal(await read(text('retained', field)), '0', 'Cached inventory cannot enter slash suggestions'); };
      await win.loadFile(${JSON.stringify(join(root, 'index.html'))});
      await wait(text('retained', 'skills') + '?.includes("alice:remote.test")');
      await visible('active', 'alice:local.test'); await visible('retained', 'alice:remote.test');
      assert.equal(await read('JSON.stringify(window.inventoryTest.cache()).includes("MCP_TEST_SECRET")'), false, 'Raw MCP configuration and unexpected response fields never enter the retained query cache');
      await wait(text('retained', 'ready') + ' === "true"');
      await click('active', 'Projectless');
      await wait(text('active', 'skills') + '?.includes("alice:local.test:global")');
      await click('active', 'Tools');
      await wait('!!document.querySelector("[role=dialog] [role=checkbox]")');
      assert.equal(await read('document.querySelector("[role=dialog] [role=checkbox]").disabled'), false, 'Projectless New Chat uses this machine’s global Tools inventory');
      assert.ok(await read('document.querySelector("[role=dialog]").textContent.includes("alice:local.test:global")'), 'Projectless Tools displays global skills');
      await read('Array.from(document.querySelectorAll("[role=dialog] button")).find(button => button.textContent === "close").click()');
      await wait('!document.querySelector("[role=dialog]")');
      await click('active', 'Projectless');
      await read('window.inventoryTest.modelView(true)');
      await wait('document.querySelector("[data-model-ready]")?.textContent === "true"');
      const modelReads = await read('window.inventoryTest.calls.filter(call => call.url.includes("/llm/v1/models")).length');
      await read('window.inventoryTest.modelView(false)'); await settle();
      await read('window.inventoryTest.pollModels()'); await settle();
      assert.equal(await read('window.inventoryTest.calls.filter(call => call.url.includes("/llm/v1/models")).length'), modelReads, 'Hidden conversations pause model polling');
      await read('window.inventoryTest.modelView(true)'); await settle();
      await read('window.inventoryTest.pollModels()');
      await wait('window.inventoryTest.calls.filter(call => call.url.includes("/llm/v1/models")).length > ' + modelReads);
      await read('window.inventoryTest.modelView(null)'); await settle();
      await read('window.inventoryTest.hold()');
      await click('active', 'Install');
      await wait(text('active', 'skills') + '?.includes("Acknowledged skill")');
      assert.equal((await read(text('retained', 'skills'))).includes('Acknowledged skill'), false, 'Installation acknowledgment cannot enter another machine inventory');
      assert.ok(await read('window.inventoryTest.pending() > 0'), 'The installed skill is visible before the refresh finishes');
      await read('window.inventoryTest.release()');
      await wait('window.inventoryTest.pending() === 0'); await settle();
      await click('retained', 'Tools'); await wait('!!document.querySelector("[role=dialog] [role=checkbox]")');
      await read('document.querySelector("[role=dialog] [role=checkbox]").click()');
      assert.equal(await read('window.inventoryTest.toggles.length'), 1, 'Verified owning-Space tools remain toggleable in a retained pane');
      await read('window.inventoryTest.remote(null); document.querySelector("[role=dialog] [role=checkbox]").click()');
      assert.equal(await read('window.inventoryTest.toggles.length'), 1, 'A disconnect revokes tool changes even before React renders the disabled checkbox');
      await settle();
      await visible('retained', 'alice:remote.test'); await readOnly();
      assert.ok(await read('document.querySelector("[role=dialog]").textContent.includes("alice:remote.test:remote-project")'), 'Saved skills remain visible in the real dialog');
      assert.ok(await read('document.querySelector("[role=dialog] [role=alert]").textContent.includes("Build")'), 'The read-only notice identifies the owning machine');
      assert.equal(await read('document.querySelector("[role=dialog] [role=checkbox]").disabled'), true);
      await read('document.querySelector("[role=dialog] [role=checkbox]").click()');
      assert.equal(await read('window.inventoryTest.toggles.length'), 1, 'Offline toggles never write chat preferences');
      const offlineCalls = await read('window.inventoryTest.calls.length'); await click('retained', 'Refresh'); await settle();
      assert.equal(await read('window.inventoryTest.calls.length'), offlineCalls, 'Offline refresh cannot fall back to the active local machine');
      win.setContentSize(560, 520); await settle();
      const smallDialog = await read('(() => { const node = document.querySelector("[role=dialog]"); const bounds = node.getBoundingClientRect(); return { ...bounds.toJSON(), innerHeight, innerWidth, maxHeight: getComputedStyle(node).maxHeight, display: getComputedStyle(node).display }; })()');
      assert.ok(smallDialog.top >= 0 && smallDialog.bottom <= smallDialog.innerHeight && smallDialog.left >= 0 && smallDialog.right <= smallDialog.innerWidth, 'Tools dialog and close action must remain inside a small window: ' + JSON.stringify(smallDialog));
      await read('var inventoryScroll = document.querySelector("[role=tabpanel]").parentElement; inventoryScroll.scrollTop = inventoryScroll.scrollHeight'); await settle();
      assert.ok(await read('(() => { const skill = Array.from(document.querySelectorAll("[role=dialog] span")).find(node => node.textContent === "alice:remote.test:remote-project").getBoundingClientRect(); const viewport = inventoryScroll.getBoundingClientRect(); return skill.top >= viewport.top && skill.bottom <= viewport.bottom; })()'), 'Saved skills remain reachable by scrolling inside the fitted dialog');
      await read('inventoryScroll.scrollTop = 0'); await settle();
      if (process.env.CAIRNLY_INVENTORY_SCREENSHOT) {
        await read('document.querySelector("[role=dialog]").getAnimations({ subtree: true }).forEach(a => { if (a.effect.getComputedTiming().iterations !== Infinity) a.finish(); })'); await settle();
        await fs.writeFile(process.env.CAIRNLY_INVENTORY_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
      }
      win.setContentSize(1000, 900); await settle();
      await read('window.inventoryTest.hold(); window.inventoryTest.remote("http://replacement.test")');
      await wait('window.inventoryTest.pending() === 4'); await visible('retained', 'alice:remote.test'); await readOnly();
      await read('window.inventoryTest.release()'); await wait(text('retained', 'ready') + ' === "true"');
      await visible('retained', 'alice:replacement.test');
      assert.equal(await read('document.querySelector("[role=dialog] [role=checkbox]").disabled'), false);
      await read('Array.from(document.querySelectorAll("[role=dialog] button")).find(button => button.textContent === "close").click()'); await wait('!document.querySelector("[role=dialog]")');
      await read('window.inventoryTest.hold(); window.inventoryTest.remote("http://replacement.test")');
      await wait('window.inventoryTest.pending() === 4'); await readOnly();
      await read('window.inventoryTest.release()'); await wait(text('retained', 'ready') + ' === "true"');
      await read('window.inventoryTest.hold()'); await click('retained', 'Project');
      await wait('window.inventoryTest.pending() === 3');
      assert.equal(await read(text('retained', 'skills')), '', 'Another project cannot borrow the previous project skills');
      assert.equal(await read(text('retained', 'prompts')), '');
      assert.equal((await read(text('retained', 'servers'))).includes('/remote'), false, 'Workspace MCP cache is partitioned by project and root');
      assert.ok((await read(text('retained', 'servers'))).includes(':global'), 'Machine-wide servers are reusable across projects');
      await read('window.inventoryTest.release()'); await wait(text('retained', 'ready') + ' === "true"');
      const warmCount = await read('window.inventoryTest.calls.length'); await click('retained', 'Project');
      await wait(text('retained', 'skills') + '.includes("remote-project")');
      assert.equal(await read('window.inventoryTest.calls.length'), warmCount, 'Warm project returns reuse verified cached data');
      await read('window.inventoryTest.hold(); window.inventoryTest.accountAs("bob")');
      await wait('window.inventoryTest.pending() === 8');
      for (const panel of ['active', 'retained']) for (const field of ['servers', 'skills', 'prompts']) assert.equal(await read(text(panel, field)), '', 'Account changes cannot reuse another user inventory');
      await read('window.inventoryTest.release()'); await wait(text('retained', 'ready') + ' === "true"');
      await read('window.inventoryTest.hold()'); await click('retained', 'Refresh'); await click('retained', 'Refresh'); await wait('window.inventoryTest.pending() === 4');
      await read('window.inventoryTest.remote("http://latest.test"); window.inventoryTest.release()');
      await wait(text('retained', 'skills') + '.includes("bob:latest.test")'); await visible('retained', 'bob:latest.test');
      await read('window.inventoryTest.fail(true); window.inventoryTest.remote("http://failed.test")');
      await wait(text('retained', 'error') + ' === "true"'); await visible('retained', 'bob:latest.test'); await readOnly();
      await read('window.inventoryTest.fail(false)'); await click('retained', 'Refresh');
      await wait(text('retained', 'ready') + ' === "true"'); await visible('retained', 'bob:failed.test');
      await read('window.inventoryTest.removeProject()'); await settle();
      for (const field of ['servers', 'skills', 'prompts']) assert.equal(await read(text('retained', field)), '', 'Removed projects cannot silently use the active Space');
      await read('window.inventoryTest.accountAs(null)'); await settle();
      for (const field of ['servers', 'skills', 'prompts']) assert.equal(await read(text('active', field) + ' ?? ""'), '', 'Sign-out clears account presentation');
      assert.deepEqual(errors, []); console.log('SPACE_INVENTORY_OK'); app.quit();
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  new Script(await readFile(join(root, 'main.cjs'), 'utf8'));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout?.on('data', value => { output += value; }); child.stderr?.on('data', value => { output += value; });
  const [code] = await once(child, 'exit'); assert.equal(code, 0, output); assert.match(output, /SPACE_INVENTORY_OK/);
});
