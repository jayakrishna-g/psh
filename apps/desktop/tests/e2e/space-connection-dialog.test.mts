import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { Script } from 'node:vm';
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

test('The Space connection dialog stays up while a switch connects', { timeout: 180_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zod-spaces-ui-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [tailwindcss(), {
      name: 'space-host-transport', enforce: 'pre',
      resolveId(id) {
        // The native titlebar brings the whole application router into the fixture.
        // Keep Marketplace itself and all catalog/install network code real.
        if (id.endsWith('/ui/page-header')) return '\0space-page-header';
        if (id.endsWith('/DesktopTitleBar')) return '\0space-titlebar';
        if (id.endsWith('/host-state-provider')) return '\0space-host';
        if (id.endsWith('/desktop-stream-manager')) return '\0space-stream-transport';
      },
      load(id) {
        if (id === '\0space-page-header') return 'export const PageHeader = () => null;';
        if (id === '\0space-titlebar') return 'export const shouldUseCustomTitleBar = () => false;';
        if (id === '\0space-host') return 'import { useSyncExternalStore } from "react"; export const useCustomLlmProvidersSupported = () => true; export const useUpdaterSnapshot = () => ({ status: "not_available", version: null, percent: null, error: null }); export const useRuntimeUrl = () => "http://local.test"; export const useRuntimeUrlForWorkspace = id => useSyncExternalStore(listener => window.electronAPI.onSpacesChanged(listener), () => window.spaceTest.runtimeForWorkspace(id)); export const useActiveWorkspaceId = () => "local-project"; export const useGatewayReachable = () => true; export const useRuntimeStatus = () => "ready"; export const useRuntimeError = () => null; export const useRuntimeSetupProgress = () => ({ phase: "ready", message: "", updatedAt: 0 }); export const postMessage = () => { throw new Error("Unexpected local recovery request"); }; export const useAppLifecycle = () => useSyncExternalStore(window.spaceTest.subscribeAccount, () => window.spaceTest.lifecycle); export const useUser = () => { const id = useSyncExternalStore(window.spaceTest.subscribeAccount, () => window.spaceTest.accountId); return id ? { id } : null; }; export const getHostStateSnapshot = () => ({ user: window.spaceTest.accountId ? { id: window.spaceTest.accountId } : null, runtimeUrl: "http://local.test", runtimeStatus: "ready", runtimeError: null }); export const useExperimentalFeature = () => true; export const useDisconnectedRemoteWorkspaceIds = () => [];';
        if (id === '\0space-stream-transport') return 'export const desktopStreamRegistry = { updateHostEndpoint() {}, subscribeEndpointChanges: () => () => {}, getWorkspaceEndpointGeneration: () => 0 }; export const desktopStreamManager = { clearChat() {} };';
      },
    }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/spaces-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'SpacesTest', fileName: () => 'renderer.js' },
      rollupOptions: { output: { assetFileNames: (asset) => asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]' } },
    },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html class="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
  await writeFile(join(root, 'main.cjs'), `
    const { app, BrowserWindow, session } = require('electron');
    const assert = require('node:assert/strict');
    const fs = require('node:fs/promises');
    app.setPath('userData', ${JSON.stringify(join(root, 'profile'))});
    app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !['file:', 'data:'].includes(new URL(details.url).protocol) }));
      const win = new BrowserWindow({ show: false, width: 1000, height: 650, webPreferences: { backgroundThrottling: false } });
      const errors = [];
      let stage = 'startup';
      const progress = setInterval(() => console.log('SPACES_PROGRESS', stage), 10000);
      progress.unref();
      win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(stage + ': ' + message); });
      const read = async text => { try { return await win.webContents.executeJavaScript(text, true); } catch (error) { console.error('Renderer script:', text, errors.join('\\n')); throw error; } };
      const wait = async text => { const end = Date.now() + 10000; while (!await read(text)) { if (Date.now() >= end) { console.error(await read('JSON.stringify({ account: window.spaceTest.accountId, ready: window.spaceTest.spacesReady(), active: document.activeElement?.tagName, href: window.spaceTest.href(), calls: window.spaceTest.calls.slice(-6), dialog: document.querySelector("[role=dialog]")?.textContent, pointerEvents: document.body.style.pointerEvents })')); } assert.ok(Date.now() < end, text + '\\n' + errors.join('\\n')); await new Promise(r => setTimeout(r, 25)); } };
      const menu = async (label) => {
        await read('document.querySelector("main [aria-haspopup=menu]").click()');
        await wait('!!document.querySelector("[role=menuitem]")');
        await read('Array.from(document.querySelectorAll("[role=menuitem]")).find(e => e.textContent.includes(' + JSON.stringify(label) + ')).click()');
      };
      await win.loadFile(${JSON.stringify(join(root, 'index.html'))});
      await wait('window.spaceTest?.initialSpacesPending() > 0');
      await read('window.spaceTest.releaseInitialSpaces()');
      await wait('!!document.querySelector("aside [role=radio]") && !!document.querySelector("main [aria-haspopup=menu]")');
      // Hidden windows move activeElement without focus events; the dismissal
      // this guards against only happens when focus events are delivered.
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      assert.equal(await read('document.hasFocus()'), true);
      const dialog = '[data-space-connection-dialog=space_remote]';
      const connecting = 'document.querySelector("output").dataset.activating === "space_remote"';
      const settle = () => read('new Promise(resolve => setTimeout(resolve, 500))');
      // Records whether the dialog ever closed between its opening and now.
      const watch = () => read('window.dialogWatch = { opened: false, closed: false }; window.dialogObserver?.disconnect(); window.dialogObserver = new MutationObserver(() => { const open = !!document.querySelector(' + JSON.stringify(dialog) + '); if (open) window.dialogWatch.opened = true; else if (window.dialogWatch.opened) window.dialogWatch.closed = true; }); window.dialogObserver.observe(document.body, { childList: true, subtree: true }); 0');
      const expectHeldOpen = async (how) => {
        await settle();
        assert.equal(await read(connecting), true, how + ': the switch is still connecting');
        assert.deepEqual(await read('window.dialogWatch'), { opened: true, closed: false }, how + ': the dialog stays up while the Space connects');
      };
      const finish = async (how) => {
        await read('window.spaceTest.release()');
        await wait('document.querySelector("output").dataset.activeSpace === "space_remote" && !document.querySelector("output").dataset.activating');
        await wait('!document.querySelector(' + JSON.stringify(dialog) + ')');
        await menu('This Mac');
        await wait('document.querySelector("output").dataset.activeSpace === "space_local" && !document.querySelector("output").dataset.activating');
      };

      stage = 'menu switch, then the page takes focus';
      await read('window.spaceTest.hold()'); await watch();
      await menu('Build');
      await wait('!!document.querySelector(' + JSON.stringify(dialog) + ')');
      // A switched-to page focuses its composer as it mounts.
      await read('document.querySelector("[data-space-dock=space_remote] input").focus()');
      await expectHeldOpen('Menu switch');
      await finish('Menu switch');

      stage = 'footer click';
      await read('window.spaceTest.hold()'); await watch();
      const icon = JSON.parse(await read('JSON.stringify(Array.from(document.querySelectorAll("aside [role=radio]")).find(e => e.getAttribute("aria-label") === "Switch Space: Build").getBoundingClientRect())'));
      for (const type of ['mouseDown', 'mouseUp']) {
        win.webContents.sendInputEvent({ type, x: Math.round(icon.x + icon.width / 2), y: Math.round(icon.y + icon.height / 2), button: 'left', clickCount: 1 });
      }
      await wait('!!document.querySelector(' + JSON.stringify(dialog) + ')');
      await expectHeldOpen('Footer switch');
      await finish('Footer switch');

      stage = 'keyboard switch restores focus';
      await read('window.spaceTest.hold(); document.querySelector("[data-space-dock=space_local] input").focus()');
      await watch();
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Right', modifiers: ['meta', 'alt'] });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Right', modifiers: ['meta', 'alt'] });
      await wait('!!document.querySelector(' + JSON.stringify(dialog) + ')');
      await expectHeldOpen('Keyboard switch');
      assert.equal(await read('document.activeElement?.getAttribute("aria-label")'), 'Draft space_remote', 'The progress dialog does not take the restored focus');
      await finish('Keyboard switch');

      stage = 'closing while connecting';
      await read('window.spaceTest.hold()');
      await menu('Build');
      await wait('!!document.querySelector(' + JSON.stringify(dialog) + ')');
      await read('Array.from(document.querySelectorAll(' + JSON.stringify(dialog + ' button') + ')).find(e => e.textContent.trim() === "Close").click()');
      await wait('!document.querySelector(' + JSON.stringify(dialog) + ')');
      assert.equal(await read(connecting), true, 'Close dismisses the dialog without cancelling the connection');
      await finish('Close');

      stage = 'Add Space owns its failed connection';
      // The page's machine notice is up, as in the app. Add Space shows the
      // connection itself, so its failure must not raise a second dialog.
      await read('window.spaceTest.activeNotice(true)');
      const addDialog = label => 'Array.from(document.querySelectorAll("[role=dialog] button")).find(e => e.textContent.trim() === ' + JSON.stringify(label) + ')';
      await read('Array.from(document.querySelectorAll("button")).find(e => e.getAttribute("aria-label") === "Create menu").click()');
      await wait('!!document.querySelector("[role=menu][data-open]")');
      await read('Array.from(document.querySelectorAll("[role=menu][data-open] [role=menuitem]")).find(e => e.textContent.trim() === "New Space").click()');
      await wait('!!document.querySelector("[role=dialog] section")');
      await read('Promise.all(document.getAnimations().filter(a => a.effect.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})))');
      await read('document.querySelector("[aria-label=Machine]").click()');
      await wait('!!document.querySelector("[role=option]")');
      await read('Array.from(document.querySelectorAll("[role=option]")).find(e => e.textContent.includes("test-ssh")).click()');
      await wait('(' + addDialog('Create & connect') + ')?.disabled === false');
      await read('window.spaceTest.holdCreated(); window.spaceTest.failCreated()');
      // Focus can close the notice again at once, so record whether it ever opened.
      await read('window.noticeWatch = { opened: false }; window.noticeObserver = new MutationObserver(() => { if (document.querySelector("[data-space-status-dialog]")) window.noticeWatch.opened = true; }); window.noticeObserver.observe(document.body, { childList: true, subtree: true }); 0');
      await read(addDialog('Create & connect') + '.click()');
      await wait('document.querySelector("[role=dialog] [role=status]")?.textContent.includes("Connecting to runtime")');
      await read('window.spaceTest.releaseCreated()');
      await wait('document.querySelector("[role=dialog] [role=alert]")?.textContent.includes("Runtime unavailable")');
      await settle();
      assert.equal(await read('document.querySelector("output").dataset.activeSpace.startsWith("created-")'), true, 'The new Space is the active one');
      assert.equal(await read('document.querySelectorAll("[role=dialog]").length'), 1, 'Only Add Space reports the failed connection');
      assert.equal(await read('window.noticeWatch.opened'), false, 'The page notice never opens over Add Space');
      await read(addDialog('Close') + '.click()');
      await wait('!document.querySelector("[role=dialog]")');
      await settle();
      assert.equal(await read('window.noticeWatch.opened'), false, 'Closing Add Space does not reveal a second copy of the failure');
      await read('window.noticeObserver.disconnect(); window.spaceTest.activeNotice(false)');

      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
      win.webContents.debugger.detach();
      assert.deepEqual(errors, []);
      console.log('SPACE_DIALOG_OK');
      app.quit();
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  new Script(await readFile(join(root, 'main.cjs'), 'utf8'));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', (value) => { output += value; if (process.env.ZOD_SPACES_UI_PROGRESS) process.stdout.write(value); });
  child.stderr?.on('data', (value) => { output += value; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
  assert.match(output, /SPACE_DIALOG_OK/);
});
