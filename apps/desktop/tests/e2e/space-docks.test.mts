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

test('Space docks retain split panes without leaking focus or native surfaces across routes, Spaces and accounts', { timeout: 90_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-space-docks-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [tailwindcss(), { name: 'space-dock-runtime-body', enforce: 'pre',
      resolveId(id, importer) {
        if (id === './ChatPanel' && importer?.endsWith('/ChatDock.tsx')) return fileURLToPath(new URL('./fixtures/space-dock-pane.tsx', import.meta.url));
        if (id === '../components/BrowserSurfaceHost' && importer?.endsWith('/register-browser-surface.tsx')) return fileURLToPath(new URL('./fixtures/space-dock-browser-host.tsx', import.meta.url));
        if (id.endsWith('/host-state-provider')) return '\0dock-host';
      },
      load(id) { if (id === '\0dock-host') return 'export const useActiveWorkspaceId = () => null;'; },
    }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/space-docks-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'SpaceDocksTest', fileName: () => 'renderer.js' },
      rollupOptions: { output: { assetFileNames: asset => asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]' } },
    },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html class="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
  await writeFile(join(root, 'main.cjs'), `
    const { app, BrowserWindow, session } = require('electron');
    const assert = require('node:assert/strict');
    app.setPath('userData', ${JSON.stringify(join(root, 'profile'))});
    app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !['file:', 'data:'].includes(new URL(details.url).protocol) }));
      const win = new BrowserWindow({ show: false, width: 1000, height: 650, webPreferences: { backgroundThrottling: false } });
      const errors = [];
      win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
      const read = async code => { try { return await win.webContents.executeJavaScript(code, true); } catch (error) { console.error('Renderer script:', code, errors.join('\\n')); throw error; } };
      const wait = async code => { const end = Date.now() + 10000; while (!await read(code)) { assert.ok(Date.now() < end, code + '\\n' + errors.join('\\n')); await new Promise(r => setTimeout(r, 25)); } };
      await win.loadFile(${JSON.stringify(join(root, 'index.html'))});
      await wait('window.dockTest.panes().length === 1');
      const first = (await read('window.dockTest.panes()'))[0].id;
      const second = await read('window.dockTest.split("local-project", "local-two")');
      await wait('window.dockTest.panes().length === 2 && window.dockTest.href().endsWith("local-two")');
      await wait('window.dockTest.bounds[' + JSON.stringify(first) + ']?.visible && window.dockTest.bounds[' + JSON.stringify(second) + ']?.visible');
      // Strict Mode cold mounts may replay effects. Retention must cause no
      // additional cleanup after the live panes and transports have settled.
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      await read('window.dockTest.unmounts.length = 0; window.dockTest.ptyCloses.length = 0;');
      await read(${JSON.stringify(`var draft = document.querySelector('[aria-label="Draft local-two"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(draft, "unsent local draft"); draft.dispatchEvent(new Event("input", { bubbles: true }));`)});
      await read('window.dockTest.navigate("/settings")');
      await wait('!!document.querySelector("[data-settings]")');
      assert.deepEqual(await read('window.dockTest.unmounts'), [], 'Settings retains the live split panes');
      assert.deepEqual(await read('window.dockTest.panes()'), [], 'Hidden docks are not keyboard command targets');
      assert.equal(await read('window.dockTest.activeTerminal()'), null, 'Settings cannot dispatch terminal commands into a hidden Space');
      assert.deepEqual(await read('window.dockTest.ptyCloses'), [], 'Hiding a dock must not kill or detach its terminals');
      await wait('!window.dockTest.bounds[' + JSON.stringify(first) + ']?.visible && !window.dockTest.bounds[' + JSON.stringify(second) + ']?.visible');
      assert.equal(await read('window.dockTest.href()'), '/settings', 'A hidden dock must not navigate back to its chat');
      const hiddenTools = await read('window.dockTest.observations.filter(e => e.type === "dockSnapshot" && e.dock.paneId === ' + JSON.stringify(second) + ').at(-1).dock');
      assert.equal(hiddenTools.activePanelId, null);
      assert.ok(hiddenTools.panels.every(panel => panel.visible === false && panel.active === false), 'Hidden tools must not be reported as visible to Desktop automation');
      assert.equal(await read('window.dockTest.activePane()'), null, 'Hidden mini-docks cannot become transient keyboard targets');
      await read('window.dockTest.setTransient(true)');
      await wait('window.dockTest.activePane() === "new-chat:draft"');
      await read('window.dockTest.report()');
      assert.ok((await read('window.dockTest.observations.filter(e => e.type === "dockSnapshot" && e.dock.kind === "root").at(-1).dock.panels')).some(p => p.id === 'new-chat:draft'), 'Native cleanup preserves New Chat tools while retained roots report layout');
      await read('window.dockTest.setTransient(false)');
      await wait('window.dockTest.activePane() === null');
      await read('window.dockTest.setSpace("remote"); window.dockTest.navigate("/workspace/remote-project/chat/remote-one")');
      await wait('window.dockTest.panes().length === 1 && window.dockTest.panes()[0].chatId === "remote-one"');
      const remote = (await read('window.dockTest.panes()'))[0].id;
      await wait('!!document.querySelector("[data-space-dock=remote] .xterm-helper-textarea")');
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      await read('document.querySelector("[data-space-dock=remote] .xterm-helper-textarea").focus(); window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));');
      await wait('!!document.querySelector("[data-space-dock=remote] input[placeholder]")');
      assert.equal(await read('document.querySelectorAll("[data-space-dock=local] input[placeholder]").length'), 0, 'Find only opens in the focused terminal, never in hidden Spaces');
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
      win.webContents.debugger.detach();
      assert.deepEqual((await read('window.dockTest.unmounts')).filter(id => [first, second].includes(id)), [], 'Switching machines retains the previous Space layout');
      const createsBeforeReturn = await read('window.dockTest.ptyCreates.length');
      const backgroundOpen = await read('window.dockTest.command({ type: "openPanel", workspaceId: "local-project", chatId: "local-one", panel: { kind: "browser", url: "https://example.test" } })');
      assert.equal(backgroundOpen.ok, true);
      assert.equal(backgroundOpen.paneId, first, 'Agent commands stay with their chat in a retained background Space');
      assert.ok((await read('window.dockTest.href()')).endsWith('remote-one'), 'Background tool activity cannot navigate the foreground Space');
      const retained = await read('window.dockTest.observations.filter(e => e.type === "dockSnapshot" && e.dock.kind === "root").at(-1).dock');
      assert.deepEqual(retained.panels.map(p => p.id).sort(), [first, second, remote].sort(), 'Native cleanup sees retained panes from every Space');
      await read('window.dockTest.setSpace("local"); window.dockTest.navigate("/workspace/local-project/chat/local-two")');
      await wait('window.dockTest.panes().length === 2');
      assert.deepEqual((await read('window.dockTest.panes()')).map(p => p.id), [first, second]);
      assert.equal(await read(${JSON.stringify(`document.querySelector('[aria-label="Draft local-two"]').value`)}), 'unsent local draft');
      assert.ok([first, second].includes(await read('window.dockTest.activeTerminal()')), 'Returning to local cannot target the last focused remote terminal');
      assert.equal(await read('window.dockTest.ptyCreates.length'), createsBeforeReturn, 'Warm Space return reuses its existing PTYs');
      await wait('!window.dockTest.bounds[' + JSON.stringify(remote) + ']?.visible');
      const unmountsBeforeClose = (await read('window.dockTest.unmounts')).filter(id => id === remote).length;
      await read('window.dockTest.close(' + JSON.stringify(remote) + ')');
      await wait('window.dockTest.unmounts.filter(id => id === ' + JSON.stringify(remote) + ').length > ' + unmountsBeforeClose);
      assert.equal(await read('window.dockTest.panes().length'), 2, 'Closing an inactive Space pane does not clear active dock commands');
      await read('window.dockTest.setAccount("bob")');
      await wait('window.dockTest.unmounts.includes(' + JSON.stringify(first) + ') && window.dockTest.unmounts.includes(' + JSON.stringify(second) + ')');
      await wait('window.dockTest.panes().length === 1');
      assert.equal(await read(${JSON.stringify(`document.querySelector('[aria-label="Draft local-two"]').value`)}), '', 'Account change discards retained views');
      const freshLocal = (await read('window.dockTest.panes()'))[0].id;
      await read('window.dockTest.setSpace("remote")');
      await wait('!!document.querySelector("[data-space-dock=remote]")');
      assert.equal(await read('window.dockTest.panes().length'), 0, 'Selecting a Space before its route resolves cannot import the outgoing chat');
      assert.equal(await read('window.dockTest.split("local-project", "wrong-space")'), null, 'Imperative split cannot cross a Space ownership boundary');
      await read('window.dockTest.navigate("/workspace/remote-project/chat/remote-two")');
      await wait('window.dockTest.panes().length === 1');
      const removedRemote = (await read('window.dockTest.panes()'))[0].id;
      await read('window.dockTest.setSpace("local"); window.dockTest.navigate("/workspace/local-project/chat/local-two")');
      await wait('window.dockTest.panes()[0]?.id === ' + JSON.stringify(freshLocal));
      await read('window.dockTest.setSpaces([{ id: "local", workspaceIds: ["local-project"] }])');
      await wait('!document.querySelector("[data-space-dock=remote]")');
      assert.equal(await read('window.dockTest.panes()[0].id'), freshLocal, 'Removing an inactive Space preserves the foreground dock');
      assert.ok((await read('window.dockTest.destroyed')).includes(removedRemote), 'Space removal destroys its pane-owned native browsers');
      await read('window.dockTest.setSpaces([{ id: "local", workspaceIds: [] }])');
      await wait('window.dockTest.panes().length === 0 && window.dockTest.activePane() === null');
      await wait('window.dockTest.observations.filter(e => e.type === "dockSnapshot" && e.dock.kind === "root").at(-1).dock.panels.length === 0');
      assert.ok((await read('window.dockTest.ptyCloses')).includes(freshLocal), 'Project removal closes its retained terminal lifetime');
      assert.deepEqual(errors, []);
      console.log('SPACE_DOCKS_OK'); app.quit();
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', value => { output += value; });
  child.stderr?.on('data', value => { output += value; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
  assert.match(output, /SPACE_DOCKS_OK/);
});
