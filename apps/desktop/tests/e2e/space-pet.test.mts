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

test('Pet chat stays local while the main window has an SSH Space selected', { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-space-pet-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => { if (child && child.exitCode === null) child.kill('SIGKILL'); await rm(root, { recursive: true, force: true }); });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' }, worker: { format: 'es' },
    plugins: [tailwindcss(), { name: 'pet-transport', enforce: 'pre', resolveId(id, importer) {
      if (/\/desktop-stream-manager(?:\.ts)?$/.test(id) && !importer?.endsWith('/chat-recovery-transport.ts')) return fileURLToPath(new URL('./fixtures/chat-recovery-transport.ts', import.meta.url));
    } }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/chat-recovery-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'PetTest', fileName: () => 'renderer.js' },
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
      const win = new BrowserWindow({ show: false, width: 1000, height: 800, webPreferences: { backgroundThrottling: false } });
      const errors = [];
      const failures = [];
      win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
      const read = code => win.webContents.executeJavaScript(code, true);
      const wait = async code => { const end = Date.now() + 10000; while (!await read(code)) {
        assert.ok(Date.now() < end, code + '\\n' + await read('document.body.textContent.slice(-1800)') + '\\n' + errors.join('\\n'));
        await new Promise(resolve => setTimeout(resolve, 25));
      } };
      const check = async (name, run) => {
        errors.length = 0;
        try { await run(); assert.deepEqual(errors, []); console.log('PASS ' + name); }
        catch (error) { failures.push(name); console.error(name, error); }
      };
      await check('Pet renders the real local ChatShell without main-window navigation', async () => {
        await win.loadFile(${JSON.stringify(join(root, 'index.html'))}, { hash: 'pet-chat' });
        await wait('window.chatRecovery?.loaded("pet-chat", "local-project") === "Loaded pet-chat"');
        await wait('!!document.querySelector("[contenteditable=true]")');
        assert.equal(await read('document.querySelector("[contenteditable=true]").isContentEditable'), true);
        assert.ok(await read('window.chatRecovery.requests.some(url => url === "http://local.test/api/workspaces/local-project/chats/pet-chat")'));
        assert.equal(await read('window.chatRecovery.requests.some(url => url.startsWith("http://remote.test/"))'), false, 'Pet must not borrow the selected SSH machine');
        assert.deepEqual(await read('window.chatRecovery.activatedSpaces'), [], 'Opening Pet cannot switch the main window Space');
        assert.deepEqual(await read('window.chatRecovery.unexpectedRequests'), []);
      });
      await check('Pet keeps its chat while its project is on the active Space', async () => {
        // With its project's Space active, the composer's git island looks up the
        // branch's MR, as it does once a message sent from the Pet starts a chat.
        // The Pet has no main-window Space navigation and must not need it.
        await win.loadURL('about:blank');
        await win.loadFile(${JSON.stringify(join(root, 'index.html'))}, { hash: 'pet-chat' });
        await wait('window.chatRecovery?.loaded("pet-chat", "local-project") === "Loaded pet-chat"');
        await read('window.chatRecovery.selectSpace("space_local")');
        await wait('window.chatRecovery.activeSpace() === "space_local"');
        // The island's MR lookup is mounted: this is where the Pet used to crash.
        await wait('window.chatRecovery.hasQuery("workspace-mr-lookup")');
        await read('new Promise(resolve => setTimeout(resolve, 300))');
        assert.equal(await read('!!document.querySelector("[contenteditable=true]")'), true, 'The Pet chat stays mounted');
        assert.deepEqual(await read('window.chatRecovery.unexpectedRequests'), []);
      });
      await check('Pet sends its first prompt only once its chat has stored a model', async () => {
        // A Pet chat is created without a model and shown with the default
        // one, so the quick-chat prompt can go out before any model is stored.
        // The Runtime builds a turn from the chat's stored preferences alone:
        // a prompt that overtakes the save fails with "No LLM selected".
        await win.loadURL('about:blank');
        await win.loadFile(${JSON.stringify(join(root, 'index.html'))}, { hash: 'pet-chat', query: { initial: 'hi', holdPetPatch: '1' } });
        await wait('window.chatRecovery?.petEvents?.some(event => /^(patch|send):/.test(event))');
        await read('new Promise(resolve => setTimeout(resolve, 500))');
        const inFlight = await read('window.chatRecovery.petEvents');
        assert.ok(!inFlight.some(event => event.startsWith('send:')), 'The prompt waits for the save in flight: ' + JSON.stringify(inFlight));
        await read('window.chatRecovery.releasePetPatch()');
        await wait('window.chatRecovery.petEvents.some(event => event.startsWith("send:"))');
        const events = await read('window.chatRecovery.petEvents');
        const sent = events.find(event => event.startsWith('send:'));
        assert.notEqual(sent, 'send:null', 'The prompt carries a model: ' + JSON.stringify(events));
        assert.ok(events.indexOf('patched') >= 0 && events.indexOf('patched') < events.indexOf(sent),
          'The save lands before the prompt: ' + JSON.stringify(events));
        assert.ok(events.includes('patch:' + sent.slice('send:'.length)), 'The sent model was stored: ' + JSON.stringify(events));
      });
      await check('Escape hides the Pet past a panel kept hidden, not past a shown one', async () => {
        // The Pet keeps its bell panel, a dialog, mounted but hidden once opened.
        await win.loadURL('about:blank');
        await win.loadFile(${JSON.stringify(join(root, 'index.html'))}, { hash: 'pet-chat' });
        await wait('Boolean(document.querySelector(".ghost-mode-surface"))');
        await read('(() => { const kept = document.createElement("div"); kept.hidden = true; kept.id = "kept-panel"; const panel = document.createElement("section"); panel.setAttribute("role", "dialog"); kept.append(panel); document.body.append(kept); })()');
        const escape = 'document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))';
        await read(escape);
        await wait('window.chatRecovery.petEvents.includes("hide")');
        await read('window.chatRecovery.petEvents.length = 0');
        await read('document.getElementById("kept-panel").hidden = false');
        await read(escape);
        await read('new Promise(resolve => setTimeout(resolve, 200))');
        assert.equal(await read('window.chatRecovery.petEvents.includes("hide")'), false, 'A shown dialog keeps Escape');
      });
      win.destroy(); app.exit(failures.length ? 1 : 0);
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout!.on('data', chunk => { output += chunk; }); child.stderr!.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
});
