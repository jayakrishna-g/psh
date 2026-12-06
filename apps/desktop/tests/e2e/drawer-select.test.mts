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

test('a drawer hosts a working select and dismisses by swipe or outside click', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-drawer-select-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' }, plugins: [tailwindcss(), react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/drawer-select-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'DrawerTest', fileName: () => 'renderer.js' },
      rollupOptions: { output: { assetFileNames: (asset) => asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]' } } },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
  await writeFile(join(root, 'main.cjs'), `
    const { app, BrowserWindow, session } = require('electron');
    const assert = require('node:assert/strict');
    app.setPath('userData', ${JSON.stringify(join(root, 'profile'))});
    app.disableHardwareAcceleration();
    let stage = 'start';
    setTimeout(() => { console.error('DRAWER_SELECT_STUCK at ' + stage); app.exit(1); }, 20000);
    app.whenReady().then(async () => {
      session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !['file:', 'data:'].includes(new URL(details.url).protocol) }));
      const win = new BrowserWindow({ show: false, width: 900, height: 700, webPreferences: { backgroundThrottling: false } });
      const read = code => win.webContents.executeJavaScript(code, true);
      const wait = async code => { const end = Date.now() + 5000; while (!await read(code)) { assert.ok(Date.now() < end, code); await new Promise(r => setTimeout(r, 20)); } };
      // Real mouse input, so the pointer-events and focus boundaries apply.
      const click = async selector => {
        const { x, y } = await read('(() => { const r = ' + selector + '.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()');
        win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      };
      const option = label => 'Array.from(document.querySelectorAll("[role=option]")).find(e => e.textContent.trim() === ' + JSON.stringify(label) + ')';
      await win.loadFile(${JSON.stringify(join(root, 'index.html'))});
      await wait('!!window.drawerTest');
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      stage = 'open drawer';
      await click('document.querySelector("button")');
      await wait('window.drawerTest.open() && !!document.querySelector("[aria-label^=Time]")');
      await read('Promise.all(document.getAnimations().map(a => a.finished.catch(() => {})))');
      stage = 'open select';
      await click('document.querySelector("[aria-label^=Time]")');
      await wait('!!(' + option('48 hours') + ')');
      await read('Promise.all(document.getAnimations().map(a => a.finished.catch(() => {})))');
      // Base UI holds the options off the pointer for a moment after opening, so
      // the opening click cannot pick one; then they must take it, which they
      // never did under Vaul's Radix dialog.
      await wait('getComputedStyle(' + option('48 hours') + ').pointerEvents !== "none"');
      stage = 'pick option';
      await click(option('48 hours'));
      await wait('window.drawerTest.hours() === "48"');
      assert.equal(await read('window.drawerTest.open()'), true, 'Choosing an option keeps the drawer open');
      await wait('document.activeElement?.getAttribute("aria-label") === "Time window"');
      // Dragged back towards its edge, the drawer dismisses.
      stage = 'swipe to dismiss';
      const popup = await read('(() => { const r = document.querySelector("[data-slot=drawer-content]").getBoundingClientRect(); return { x: Math.round(r.x + 40), y: Math.round(r.y + r.height / 2) }; })()');
      win.webContents.sendInputEvent({ type: 'mouseDown', x: popup.x, y: popup.y, button: 'left', clickCount: 1 });
      for (let step = 1; step <= 12; step++) {
        win.webContents.sendInputEvent({ type: 'mouseMove', x: popup.x + step * 30, y: popup.y, button: 'left', modifiers: ['leftButtonDown'] });
        await new Promise(r => setTimeout(r, 16));
      }
      win.webContents.sendInputEvent({ type: 'mouseUp', x: popup.x + 360, y: popup.y, button: 'left', clickCount: 1 });
      await wait('!window.drawerTest.open()');
      // And a click beside it closes it too.
      stage = 'outside click';
      await read('Promise.all(document.getAnimations().map(a => a.finished.catch(() => {})))');
      await click('document.querySelector("button")');
      await wait('window.drawerTest.open() && !!document.querySelector("[data-slot=drawer-content]")');
      await read('Promise.all(document.getAnimations().map(a => a.finished.catch(() => {})))');
      win.webContents.sendInputEvent({ type: 'mouseDown', x: 40, y: 300, button: 'left', clickCount: 1 });
      win.webContents.sendInputEvent({ type: 'mouseUp', x: 40, y: 300, button: 'left', clickCount: 1 });
      await wait('!window.drawerTest.open()');
      console.log('DRAWER_SELECT_OK'); app.quit();
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  let output = '';
  child.stdout?.on('data', value => { output += value; });
  child.stderr?.on('data', value => { output += value; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
  assert.match(output, /DRAWER_SELECT_OK/);
});
