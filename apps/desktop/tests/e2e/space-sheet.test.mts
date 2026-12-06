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

const desktop = new URL('../../', import.meta.url);
const require = createRequire(import.meta.url);

test('retained chat sheets handle Escape only in their visible focused pane', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-space-sheet-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' }, plugins: [react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/space-sheet-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'SheetTest', fileName: () => 'renderer.js' } },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html><body><div id="root"></div><script src="renderer.js"></script></body></html>');
  await writeFile(join(root, 'main.cjs'), `
    const { app, BrowserWindow, session } = require('electron');
    const assert = require('node:assert/strict');
    app.setPath('userData', ${JSON.stringify(join(root, 'profile'))});
    app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !['file:', 'data:'].includes(new URL(details.url).protocol) }));
      const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
      const errors = [];
      win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
      const read = code => win.webContents.executeJavaScript(code, true);
      const wait = async code => { const end = Date.now() + 5000; while (!await read(code)) { assert.ok(Date.now() < end, code); await new Promise(r => setTimeout(r, 20)); } };
      await win.loadFile(${JSON.stringify(join(root, 'index.html'))});
      await wait('!!window.sheetTest');
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      await read('document.querySelector("[data-pane=second] [role=dialog] button").focus()');
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await wait('!document.querySelector("[data-pane=second] [role=dialog]")');
      assert.deepEqual(await read('window.sheetTest.escapes'), ['second'], 'An inactive Space must not dismiss its own sheet on foreground Escape');
      assert.equal(await read('document.activeElement.getAttribute("aria-label")'), 'Composer second', 'Escape focuses the owning composer, not the first retained composer');
      await read('window.sheetTest.firstVisible(true)');
      await wait('!document.querySelector("[data-pane=first]").hidden');
      assert.equal(await read('!!document.querySelector("[data-pane=first] [role=dialog]")'), true, 'Returning to the Space retains its unanswered sheet');
      await read('Array.from(document.querySelectorAll("button")).find(e => e.textContent === "Open second").click()');
      await wait('!!document.querySelector("[data-pane=second] [role=dialog]")');
      await read('document.querySelector("[data-pane=second] [role=dialog] button").focus()');
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await wait('!document.querySelector("[data-pane=second] [role=dialog]")');
      assert.deepEqual(await read('window.sheetTest.escapes'), ['second', 'second'], 'Split panes do not both consume one Escape');
      assert.equal(await read('document.activeElement.getAttribute("aria-label")'), 'Composer second');
      assert.equal(await read('!!document.querySelector("[data-pane=first] [role=dialog]")'), true);
      await read('var action = document.querySelector("[data-pane=first] [role=dialog] button"); action.focus(); var handledEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }); handledEscape.preventDefault(); action.dispatchEvent(handledEscape);');
      assert.deepEqual(await read('window.sheetTest.escapes'), ['second', 'second'], 'A nested control can consume Escape without dismissing the containing sheet');
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await wait('!document.querySelector("[data-pane=first] [role=dialog]")');
      assert.deepEqual(await read('window.sheetTest.escapes'), ['second', 'second', 'first']);
      assert.equal(await read('document.activeElement.getAttribute("aria-label")'), 'Composer first');
      assert.deepEqual(errors, []);
      console.log('SPACE_SHEETS_OK'); app.quit();
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', value => { output += value; });
  child.stderr?.on('data', value => { output += value; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
  assert.match(output, /SPACE_SHEETS_OK/);
});
