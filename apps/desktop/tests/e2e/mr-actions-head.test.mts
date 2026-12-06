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
import type { BrowserWindow } from 'electron';

const desktop = new URL('../../', import.meta.url);
const require = createRequire(import.meta.url);
async function checkHeadChange(win: BrowserWindow, nativeRequire: NodeRequire, kind: 'bot' | 'merge' | 'navigation') {
  const assert = nativeRequire('node:assert/strict');
  const read = (code: string) => win.webContents.executeJavaScript(code, true);
  const settle = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const wait = async (code: string) => {
    const end = Date.now() + 8000;
    while (!await read(code)) {
      assert.ok(Date.now() < end, code + '\n' + await read('document.body.innerText'));
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const button = (label: string) => 'Array.from(document.querySelectorAll("button")).find(e => e.textContent.trim() === ' + JSON.stringify(label) + ')';
  await wait(button('Merge') + ' && !' + button('Merge') + '.disabled');
  if (kind === 'bot') {
    await read(button('Run pipeline') + '.click()');
    await wait('window.headTest.pendingReplies() === 1');
    await read('window.headTest.setHead("sha-2")');
    await wait('document.querySelector("[data-reviewed-head]").textContent === "sha-2"'); await settle();
    assert.equal(await read(button('Run pipeline') + '.disabled'), false, 'An advanced MR head must settle the old bot wait and permit a new trigger');
    assert.ok(await read('document.body.textContent.toLowerCase().includes("head changed")'), 'Cancelled bot polling explains the head change');
    await read('window.headTest.releaseReplies()'); await settle();
    assert.equal(await read('document.body.textContent.includes("waiting…")'), false, 'A retired poll response cannot resurrect waiting state');
  } else if (kind === 'merge') {
    await read(button('Merge') + '.click()');
    await wait('!!document.querySelector("[role=dialog]")');
    await read('window.headTest.setHead("sha-2")');
    await wait('document.querySelector("[data-reviewed-head]").textContent === "sha-2"'); await settle();
    const confirm = 'Array.from(document.querySelectorAll("[role=dialog] button")).find(e => e.textContent.trim() === "Merge")';
    await read(confirm + '.click()');
    await wait('!document.querySelector("[role=dialog]")'); await settle();
    assert.deepEqual(await read('window.headTest.writes'), [], 'Confirmation for an old head must not dispatch a merge');
    assert.ok(await read('document.body.textContent.toLowerCase().includes("head changed")'), 'A rejected confirmation must explain why the merge was not sent');
    await read(button('Merge') + '.click()'); await wait('!!document.querySelector("[role=dialog]")');
    await read(confirm + '.click()'); await wait('window.headTest.writes.length === 1');
    assert.equal(await read('window.headTest.writes[0].body.sha'), 'sha-2', 'A fresh confirmation merges only the currently reviewed head');
  } else {
    await read('window.headTest.startProject(); window.headTest.navigateCurrent("/marketplace", true)'); await settle();
    assert.equal(await read('window.headTest.projectOwnerCurrent()'), true, 'An already-aborted navigation cannot retire pending project work');
    assert.equal(await read('window.headTest.href()'), '/mr-hub');
    await read('window.headTest.navigateCurrent("/workspace/foreign/chat/new").catch(() => {})'); await settle();
    assert.equal(await read('window.headTest.projectOwnerCurrent()'), true, 'An invalid foreign view cannot retire pending project work');
    await read('window.headTest.navigateCurrent()');
    await wait('window.headTest.href() === "/marketplace"');
    await read('window.headTest.finishProject()'); await settle();
    assert.equal(await read('document.querySelector("[data-project-action]").textContent'), 'Created', 'A current-Space navigation must not strand an admitted worktree operation');
    assert.equal(await read('window.headTest.activations()'), 0, 'Same-machine navigation does not re-activate its Runtime');
  }
}

test('MR head changes settle bot polling and reject obsolete merge confirmations with feedback', { timeout: 90_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-mr-head-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => { if (child && child.exitCode === null) child.kill('SIGKILL'); await rm(root, { recursive: true, force: true }); });
  await build({ configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [{ name: 'head-fixture-host', enforce: 'pre', resolveId(id) {
      if (id.endsWith('/host-state-provider')) return '\0head-host';
      if (id.endsWith('/desktop-stream-manager')) return '\0head-stream';
    }, load(id) {
      if (id === '\0head-host') return 'export const useUser = () => ({ id: "alice" }); export const getHostStateSnapshot = () => ({ user: { id: "alice" }, runtimeUrl: "http://local.test", runtimeStatus: "ready", runtimeError: null }); export const useRuntimeUrl = () => "http://local.test"; export const useRuntimeStatus = () => "ready"; export const useRuntimeError = () => null;';
      if (id === '\0head-stream') return 'export const desktopStreamRegistry = { updateHostEndpoint() {} };';
    } }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false, lib: { entry: fileURLToPath(new URL('./fixtures/mr-actions-head-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'HeadTest', fileName: () => 'renderer.js' }, rollupOptions: { output: { assetFileNames: '[name][extname]' } } },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
  await writeFile(join(root, 'main.cjs'), `
    const { app, BrowserWindow, session } = require('electron');
    const __name = (fn) => fn;
    app.setPath('userData', ${JSON.stringify(join(root, 'profile'))}); app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !['file:', 'data:'].includes(new URL(details.url).protocol) }));
      const win = new BrowserWindow({ show: false, width: 1000, height: 800, webPreferences: { backgroundThrottling: false } });
      const errors = [];
      for (const kind of ['bot', 'merge', 'navigation']) {
        await win.loadFile(${JSON.stringify(join(root, 'index.html'))});
        try { await (${checkHeadChange.toString()})(win, require, kind); } catch (error) { errors.push(kind + ': ' + error.stack); }
      }
      if (errors.length) { console.error(errors.join('\\n')); app.exit(1); } else app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  child = spawn(require('electron'), [join(root, 'main.cjs')], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout!.on('data', data => { output += data; }); child.stderr!.on('data', data => { output += data; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
});
