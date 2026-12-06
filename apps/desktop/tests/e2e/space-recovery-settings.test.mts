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

async function checkRecoverySettings(win: BrowserWindow, nativeRequire: NodeRequire) {
  const assert = nativeRequire('node:assert/strict');
  const errors: string[] = [];
  win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
  const read = (code: string) => win.webContents.executeJavaScript(code, true);
  const settle = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const wait = async (code: string) => {
    const end = Date.now() + 10000;
    while (!await read(code)) {
      assert.ok(Date.now() < end, code + '\n' + errors.join('\n') + '\n' + await read('document.body.textContent.slice(-2500)'));
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const check = 'Array.from(document.querySelectorAll("button")).find(e => e.textContent.trim() === "Check again")';
  const recover = 'Array.from(document.querySelectorAll("button")).find(e => e.textContent.trim() === "Recover")';
  const confirm = 'Array.from(document.querySelectorAll("[role=dialog] button")).find(e => e.textContent.trim() === "Recover")';
  const calls = 'window.chatRecovery.recoveryCalls';
  const runs = calls + '.filter(call => call.url.endsWith("/run"))';
  const remoteReads = calls + '.filter(call => call.url === "http://remote.test/api/chat-recovery/status")';
  const mismatch = (count: number) => 'document.body.textContent.includes("Missing from the index: ' + count + ' chats")';
  const ready = async (count: number) => { await wait(mismatch(count) + ' && !' + check + '.disabled'); };
  const remoteBody = { workspaces: [{ workspace_id: 'remote-project', workspace_root: '/remote', workspace_key: 'remote-project-key' }] };
  const localBody = { workspaces: [{ workspace_id: 'local-project', workspace_root: '/local', workspace_key: null }] };
  await ready(5);
  assert.deepEqual(await read(remoteReads + '[0].body'), remoteBody,
    'Remote recovery must use only this machine’s saved folder identity, never this Mac’s paths or another host’s folders');
  assert.equal(await read('document.body.textContent.includes("Check file-backed chats in Build")'), true, 'Recovery names its owning Space');

  await read('window.chatRecovery.failRecovery("status", true); ' + check + '.click()');
  await wait('document.body.textContent.includes("Could not check chat history") && !' + check + '.disabled');
  assert.equal(await read('!!(' + recover + ')'), false, 'A failed recheck must not leave an old recovery result actionable');
  await read('window.chatRecovery.failRecovery("status", false); ' + check + '.click()');
  await ready(5);

  // A delayed saved-folder read must not send a request after leaving its machine.
  const beforeFolders = await read(remoteReads + '.length');
  await read('window.chatRecovery.holdWorkspaceRead("remote"); ' + check + '.click()');
  await wait('window.chatRecovery.workspaceReadsPending() === 1');
  await read('window.chatRecovery.selectSpace("space_local")');
  await ready(2);
  await read('window.chatRecovery.releaseWorkspaceReads()');
  await settle();
  assert.equal(await read(remoteReads + '.length'), beforeFolders, 'Revocation during folder lookup stops the old POST');
  assert.deepEqual(await read(calls + '.at(-1).body'), localBody);

  // One check at a time; a late response cannot replace another machine’s results.
  await read('window.chatRecovery.selectSpace("space_remote")');
  await ready(5);
  await read('window.chatRecovery.holdRecovery("status"); ' + check + '.click(); ' + check + '.click()');
  await wait('window.chatRecovery.recoveryPending("status") > 0');
  assert.equal(await read('window.chatRecovery.recoveryPending("status")'), 1, 'Rapid clicks share one in-flight check');
  await read('window.chatRecovery.selectSpace("space_local"); window.chatRecovery.releaseRecovery("status")');
  await ready(2);
  assert.equal(await read(mismatch(5)), false);

  // Confirmation is bound to the machine and generation, including same-URL restarts.
  await read('window.chatRecovery.selectSpace("space_remote")');
  await ready(5);
  await read(recover + '.click()');
  await wait('!!document.querySelector("[role=dialog]")');
  assert.equal(await read('document.querySelector("[role=dialog]").textContent.includes("Build")'), true);
  await read('window.chatRecovery.selectSpace("space_local")');
  await ready(2);
  assert.equal(await read('!!document.querySelector("[role=dialog]")'), false, 'Switching Space disposes the old confirmation');
  await read('window.chatRecovery.selectSpace("space_remote")');
  await ready(5);
  await read(recover + '.click()');
  await wait('!!document.querySelector("[role=dialog]")');
  await read('window.chatRecovery.replaceEndpoint("http://remote.test")');
  await ready(5);
  assert.equal(await read('!!document.querySelector("[role=dialog]")'), false, 'Same-address Runtime replacement also requires new confirmation');
  assert.deepEqual(await read(runs), []);

  // Account replacement cannot inherit a confirmation or the previous index result.
  await read(recover + '.click()');
  await wait('!!document.querySelector("[role=dialog]")');
  await read('window.chatRecovery.login("bob")');
  await ready(7);
  assert.equal(await read('!!document.querySelector("[role=dialog]")'), false);
  assert.deepEqual(await read(runs), []);

  // Once admitted, recovery stays on the original machine; completion is not a
  // notification, cache update, or busy-state change in the replacement Space.
  await read('window.chatRecovery.holdRecovery("run"); ' + recover + '.click()');
  await wait('!!document.querySelector("[role=dialog]")');
  await read(confirm + '.click(); ' + confirm + '.click()');
  await wait('window.chatRecovery.recoveryPending("run") > 0');
  assert.equal(await read(runs + '.length'), 1, 'Repeated confirmation cannot run recovery twice');
  assert.deepEqual(await read(runs + '[0].body'), remoteBody);
  assert.equal(await read(runs + '[0].account'), 'bob');
  await read('window.chatRecovery.selectSpace("space_local")');
  await ready(7);
  await read('window.chatRecovery.releaseRecovery("run")');
  await settle();
  assert.equal(await read('document.body.textContent.includes("A database backup was created first")'), false, 'Late success is not shown on another machine');
  assert.equal(await read(mismatch(7)), true);

  // Offline diagnostics grant no capability and do not display a stale result.
  const beforeOffline = await read(calls + '.length');
  await read('window.chatRecovery.localStatus("starting")');
  await wait(check + '.disabled');
  await settle();
  assert.equal(await read(calls + '.length'), beforeOffline);
  assert.equal(await read(mismatch(7)), false);
  await read('window.chatRecovery.localStatus("ready")');
  await ready(7);

  // A failed recovery keeps the same machine's diagnosis and permits explicit retry.
  await read('window.chatRecovery.failRecovery("run", true); ' + recover + '.click()');
  await wait('!!document.querySelector("[role=dialog]")');
  await read(confirm + '.click()');
  await wait('document.body.textContent.includes("Chat history recovery failed") && !' + recover + '.disabled');
  assert.equal(await read(mismatch(7)), true);
  await read('window.chatRecovery.failRecovery("run", false)');

  // A normal local recovery still confirms, uses saved identities and reports a backup.
  await read(recover + '.click()');
  await wait('!!document.querySelector("[role=dialog]")');
  await read(confirm + '.click()');
  await wait('document.body.textContent.includes("A database backup was created first")');
  assert.deepEqual(await read(runs + '.at(-1).body'), localBody);
  assert.equal(await read(runs + '.at(-1).url'), 'http://local.test/api/chat-recovery/run');
  assert.equal(await read('!!(' + recover + ')'), false, 'Completed recovery removes the recovery action');
  await read('window.chatRecovery.selectSpace("space_remote")');
  await wait('document.body.textContent.includes("7 chats and 7 segments are indexed") && !' + check + '.disabled');
  assert.equal(await read('document.body.textContent.includes("A database backup was created first")'), false, 'Returning rechecks this machine without replaying its old success message');

  // Request compression is each Runtime's own switch, on until turned off.
  const compression = 'document.getElementById("gateway-request-compression")';
  const compressionIs = (state: string) => compression + '?.checked === ' + state + ' && !' + compression + '.disabled';
  await wait(compressionIs('true'));
  await read(compression + '.click()');
  await wait(compressionIs('false'));
  assert.deepEqual(await read('window.chatRecovery.gatewaySettingsWrites'),
    [{ url: 'http://remote.test/api/gateway/settings', body: { request_compression: false } }]);
  await read('window.chatRecovery.selectSpace("space_local")');
  await wait(compressionIs('true'));
  await read('window.chatRecovery.selectSpace("space_remote")');
  await wait(compressionIs('false'));
  assert.equal(await read('window.chatRecovery.gatewaySettingsWrites.length'), 1, 'Switching Space only reads each Runtime');
  assert.deepEqual(await read('window.chatRecovery.unexpectedRequests'), []);
  assert.deepEqual(errors, []);
}

test('Advanced recovery uses the owning Space folders and revokes stale confirmations and results', { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-space-recovery-settings-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' }, worker: { format: 'es' },
    plugins: [tailwindcss(), { name: 'space-recovery-settings-transport', enforce: 'pre', resolveId(id, importer) {
      if (/\/desktop-stream-manager(?:\.ts)?$/.test(id) && !importer?.endsWith('/chat-recovery-transport.ts')) return fileURLToPath(new URL('./fixtures/chat-recovery-transport.ts', import.meta.url));
    } }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/chat-recovery-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'RecoverySettingsTest', fileName: () => 'renderer.js' },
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
    'const win = new BrowserWindow({ show: false, width: 1200, height: 900, webPreferences: { backgroundThrottling: false } });',
    'const __name = (value, name) => Object.defineProperty(value, "name", { value: name, configurable: true });',
    'const checks = (' + checkRecoverySettings.toString() + ')(win, require); checks.catch(() => {});',
    'await win.loadFile(' + JSON.stringify(html) + ', { hash: "recovery-settings" });',
    'await checks; console.log("SPACE_RECOVERY_SETTINGS_OK"); app.quit();',
    '}).catch(error => { console.error(error); app.exit(1); });',
  ].join('\n');
  new Script(script);
  await writeFile(join(root, 'main.cjs'), script);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout?.on('data', value => { output += value; }); child.stderr?.on('data', value => { output += value; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output); assert.match(output, /SPACE_RECOVERY_SETTINGS_OK/);
});
