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

// A local supervisor transition must not unmount retained pages or cover a
// healthy remote Space. Keep the real shell, notices, stores and toast bridges.
test('machine health stays in its Space while genuine app blockers remain global', { timeout: 180_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-space-health-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => { if (child && child.exitCode === null) child.kill('SIGKILL'); await rm(root, { recursive: true, force: true }); });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' },
    worker: { format: 'es' },
    plugins: [tailwindcss(), { name: 'space-health-transport', enforce: 'pre', resolveId(id, importer) {
      if (/\/desktop-stream-manager(?:\.ts)?$/.test(id) && !importer?.endsWith('/chat-recovery-transport.ts')) return fileURLToPath(new URL('./fixtures/chat-recovery-transport.ts', import.meta.url));
    } }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/chat-recovery-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'SpaceHealthTest', fileName: () => 'renderer.js' },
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
      const win = new BrowserWindow({ show: false, width: 1000, height: 700, webPreferences: { backgroundThrottling: false } });
      const errors = [];
      win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
      const read = async code => { try { return await win.webContents.executeJavaScript(code, true); } catch (error) { console.error(code, errors.join('\\n')); throw error; } };
      const settle = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const wait = async code => { const end = Date.now() + 10000; while (!await read(code)) { assert.ok(Date.now() < end, code + '\\n' + errors.join('\\n') + '\\n' + await read('document.body.textContent.slice(-2000)')); await new Promise(r => setTimeout(r, 25)); } };
      await win.loadFile(${JSON.stringify(join(root, 'index.html'))}, { hash: 'health' });
      const draft = ${JSON.stringify('document.querySelector(\'input[aria-label="Retained draft"]\')')};
      await wait('!!' + draft);
      await read('window.chatRecovery.navigate("/settings?section=appearance")');
      await read('window.retainedDraft = ' + draft + '; window.retainedDraft.value = "My unsaved work"; window.chatRecovery.localStatus("starting")');
      await settle();
      assert.equal(await read(draft + ' === window.retainedDraft && window.retainedDraft.isConnected'), true, 'Local runtime startup must not unmount the active remote page');
      assert.equal(await read(draft + '.value'), 'My unsaved work');
      assert.equal(await read('!!document.querySelector("[data-space-connection]")'), false, 'A local restart must not label the remote Space as disconnected');
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      const localIcon = ${JSON.stringify('document.querySelector(\'button[aria-label="Switch Space: This Mac"]\')')};
      await read(localIcon + '.focus()');
      await wait('document.querySelector("[role=tooltip]")?.textContent.includes("Connecting...")');
      await read(localIcon + '.blur()');
      await wait('!document.querySelector("[role=tooltip]")');
      await read('window.chatRecovery.localStatus("error")');
      await settle();
      await read(localIcon + '.focus()');
      await wait('document.querySelector("[role=tooltip]")?.textContent.includes("Runtime failed")');
      await read(localIcon + '.blur()');
      await wait('!document.querySelector("[role=tooltip]")');
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
      win.webContents.debugger.detach();
      const draftUncovered = ${JSON.stringify(`(() => { const e = window.retainedDraft; const r = e.getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === e; })()`)};
      assert.equal(await read(draftUncovered), true, 'A local runtime error must not cover the remote Space');
      await read('window.chatRecovery.selectSpace("space_local")');
      await wait('document.querySelector("[data-space-connection=failed]")?.textContent.includes("This Mac")');
      assert.equal(await read('!!document.querySelector("[role=dialog][data-space-status-dialog]")'), true, 'Local recovery floats over the page instead of taking a header row');
      assert.equal(await read(draft + ' === window.retainedDraft && window.retainedDraft.isConnected'), true, 'Opening local recovery preserves the mounted page and unsaved draft');
      assert.equal(await read('document.body.textContent.includes("Local fixture runtime stopped")'), false, 'Technical diagnostics start collapsed');
      await read('Array.from(document.querySelectorAll("[data-space-connection] button")).find(e => e.textContent.includes("Restart runtime")).click()');
      assert.equal(await read('window.chatRecovery.nativeMessages.filter(e => e.type === "restartRuntime").length'), 1, 'Local Retry targets the local supervisor');
      await read('window.chatRecovery.localStatus("starting")');
      await wait('!!document.querySelector("[data-space-connection=connecting]")');
      assert.equal(await read(draft + ' === window.retainedDraft'), true, 'Restarting the local Space also preserves its page');
      const runtimeIssue = { id: 'health-repair', source: 'runtime', severity: 'critical', title: 'Database needs repair',
        message: 'Local database fixture failure', requestId: 'fixture-request', retryable: false, createdAt: '2026-09-24T00:00:00Z',
        actions: [{ id: 'runtime.repair', label: 'Repair runtime' }, { id: 'runtime.rebuildDatabase', label: 'Rebuild database' }],
        presentation: { surface: 'global_blocker', kind: 'runtime_unrecoverable' } };
      await read('window.chatRecovery.localStatus("error"); window.chatRecovery.issue(' + JSON.stringify(runtimeIssue) + ')');
      await wait('Array.from(document.querySelectorAll("[data-space-connection] button")).some(e => e.textContent.includes("Repair runtime"))');
      assert.equal(await read('document.querySelector("[data-space-status-dialog]").getAttribute("aria-modal")'), null, 'Status is non-modal so the shell remains usable');
      await read('Array.from(document.querySelectorAll("[data-space-connection] button")).find(e => e.textContent.includes("Rebuild database")).click()');
      await wait('!!document.querySelector("[role=dialog]:not([data-space-status-dialog])")');
      assert.equal(await read('window.chatRecovery.issueActions.length'), 0, 'Rebuilding still requires explicit confirmation');
      await read('Array.from(document.querySelectorAll("[role=dialog] button")).find(e => e.textContent === "Keep current database").click()');
      await wait('!document.querySelector("[role=dialog]:not([data-space-status-dialog])")');
      await read('Array.from(document.querySelectorAll("[data-space-connection] button")).find(e => e.textContent.includes("Rebuild database")).click()');
      await wait('!!document.querySelector("[role=dialog]:not([data-space-status-dialog])")');
      await read('Array.from(document.querySelectorAll("[role=dialog] button")).find(e => e.textContent === "Preserve and rebuild").click()');
      await wait('window.chatRecovery.issueActions.length === 1');
      assert.deepEqual(await read('window.chatRecovery.issueActions[0]'), { id: 'runtime.rebuildDatabase', issueId: 'health-repair', payload: { confirmed: true } });
      await wait('!document.querySelector("[role=dialog]:not([data-space-status-dialog])")');
      await read('window.chatRecovery.holdIssueAction(); var repair = Array.from(document.querySelectorAll("[data-space-connection] button")).find(e => e.textContent.includes("Repair runtime")); repair.click(); repair.click()');
      await wait('window.chatRecovery.issueActions.length === 2');
      await read('window.chatRecovery.selectSpace("space_remote")');
      await wait('!document.querySelector("[data-space-connection]")');
      await read('window.chatRecovery.releaseIssueAction()');
      await settle();
      assert.equal(await read('window.chatRecovery.issueActions.length'), 2, 'Rapid clicks must not run the same repair twice');
      assert.equal(await read('document.body.textContent.includes("Old local repair failed")'), false, 'A disposed machine notice must not announce its late action error in another Space');
      await read('window.chatRecovery.selectSpace("space_local")');
      await wait('!!document.querySelector("[data-space-connection=failed]")');
      if (process.env.CAIRNLY_SPACE_HEALTH_SCREENSHOT) {
        win.setContentSize(700, 650);
        await settle();
        assert.equal(await read('document.documentElement.scrollWidth <= innerWidth'), true, 'Machine recovery fits a narrow shell');
        await require('node:fs/promises').writeFile(process.env.CAIRNLY_SPACE_HEALTH_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
        win.setContentSize(1000, 700);
        await settle();
      }
      await read(${JSON.stringify('document.querySelector(\'button[aria-label="Switch Space: Build"]\').click()')});
      await wait(${JSON.stringify('document.querySelector(\'button[aria-label="Switch Space: Build"]\')?.getAttribute("aria-checked") === "true"')});
      await settle();
      assert.equal(await read('!!document.querySelector("[data-space-connection]")'), false, 'A structured local failure does not follow the user to a remote Space');
      assert.equal(await read(draftUncovered), true);
      await read('window.chatRecovery.clearIssues(); window.chatRecovery.localStatus("ready"); window.chatRecovery.desktop({ gatewayReachable: false })');
      // Observe past the actual network bridge debounce, not merely before it.
      await read('new Promise(resolve => setTimeout(resolve, 2200))');
      const networkToast = ${JSON.stringify('document.querySelector(\'[data-sonner-toaster][data-y-position="top"] [data-sonner-toast]\')')};
      assert.equal(await read('!!' + networkToast), false, 'Local gateway health is not a remote network verdict');
      await read('window.chatRecovery.selectSpace("space_local")');
      await wait('!!' + networkToast);
      await read(networkToast + '.querySelector("button").click()');
      await wait('window.chatRecovery.networkPending()');
      await read('window.chatRecovery.selectSpace("space_remote")');
      await wait('!' + networkToast);
      await read('window.chatRecovery.releaseNetwork(true)');
      await settle();
      assert.equal(await read('document.body.textContent.includes("Connection restored")'), false, 'A late local retry cannot announce recovery in another Space');
      const compatibility = { ...runtimeIssue, id: 'health-compatibility', title: 'Compatibility fixture blocker', presentation: { surface: 'global_blocker', kind: 'compatibility_blocker' }, actions: [] };
      await read('window.chatRecovery.issue(' + JSON.stringify(compatibility) + ')');
      await wait('document.body.textContent.includes("Compatibility fixture blocker")');
      assert.equal(await read(draftUncovered), false, 'A genuine compatibility blocker still covers the app');
      await read('window.chatRecovery.clearIssues(); window.chatRecovery.desktop({ updateRequired: "Update fixture required" })');
      await wait('document.body.textContent.includes("Update fixture required")');
      assert.equal(await read(draftUncovered), false, 'Required updates remain app-wide');
      await read('window.chatRecovery.desktop({ updateRequired: null, gatewayReachable: true })');
      await settle();
      assert.equal(await read(draftUncovered), true);
      // Machine-owned diagnostics must not duplicate the shared recovery notice.
      // Exercise the actual issue store, notification bridge and Sonner renderer,
      // then send an unrelated issue to prove that notifications remain live.
      await read('window.chatRecovery.disconnect()');
      await wait('document.querySelector("[data-space-connection=disconnected]")?.textContent.includes("Build")');
      for (const source of ['network', 'runtime']) {
        const issue = { id: 'space-owned-' + source, source, severity: 'error',
          title: 'Build connection diagnostic', message: 'Fixture machine failure',
          retryable: true, createdAt: '2026-09-29T00:00:00Z',
          presentation: { surface: 'space', hostId: 'build' },
          actions: [{ id: 'diagnostics.copy', label: 'Copy diagnostics' }] };
        await read('window.chatRecovery.issue(' + JSON.stringify(issue) + ')');
        await settle();
        assert.equal(await read('document.querySelectorAll("[data-space-connection]").length'), 1,
          'One machine failure has one recovery surface');
        assert.equal(await read('Array.from(document.querySelectorAll("[data-sonner-toast]")).some(e => e.textContent.includes("Build connection diagnostic"))'), false,
          'Machine diagnostics must not repeat in a global toast');
        assert.equal(await read(draftUncovered), true, 'Machine diagnostics do not cover retained work');
      }
      await read('window.chatRecovery.runtimeFailure(' + JSON.stringify({
        kind: 'runtime_validation', code: 'runtime_validation_failed', phase: 'start',
        message: 'The remote runtime responded but could not verify the connection.',
        retryable: true, requestId: 'runtime-validation-request',
      }) + ')');
      await wait('document.querySelector("[data-space-connection=failed]")?.textContent.includes("could not verify the connection")');
      assert.equal(await read('document.querySelectorAll("[data-space-connection]").length'), 1);
      assert.equal(await read('document.querySelector("[data-space-connection]").textContent.includes("could not start")'), false,
        'A responding Runtime must not be described as failing to start');
      assert.equal(await read('document.body.textContent.includes("runtime-validation-request")'), false,
        'Technical diagnostics stay collapsed by default');
      await read('Array.from(document.querySelectorAll("[data-space-connection] button")).find(e => e.textContent.includes("Details")).click()');
      await wait('document.querySelector("[data-space-connection]")?.textContent.includes("runtime-validation-request")');
      assert.equal(await read('Array.from(document.querySelectorAll("[data-space-connection] button")).some(e => e.textContent.trim() === "Retry")'), true);
      assert.equal(await read(draftUncovered), true, 'Runtime validation errors leave retained work accessible');
      const unexpectedIssue = { id: 'unexpected-space-selection', source: 'renderer', severity: 'error',
        title: 'Could not save Space selection', message: 'Fixture unexpected failure',
        retryable: false, createdAt: '2026-09-29T00:00:01Z', actions: [], presentation: { surface: 'toast' } };
      await read('window.chatRecovery.issue(' + JSON.stringify(unexpectedIssue) + ')');
      await wait('Array.from(document.querySelectorAll("[data-sonner-toast]")).some(e => e.textContent.includes("Could not save Space selection"))');
      assert.deepEqual(errors, []);
      assert.deepEqual(await read('window.chatRecovery.unexpectedRequests'), []);
      console.log('SPACE_HEALTH_OK'); app.quit();
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  new Script(await readFile(join(root, 'main.cjs'), 'utf8'));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout?.on('data', value => { output += value; }); child.stderr?.on('data', value => { output += value; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output); assert.match(output, /SPACE_HEALTH_OK/);
});
