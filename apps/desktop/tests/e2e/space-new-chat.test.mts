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

test('New Chat setup stays on its initiating Space without taking focus after a switch', { timeout: 90_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-space-new-chat-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => { if (child && child.exitCode === null) child.kill('SIGKILL'); await rm(root, { recursive: true, force: true }); });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' }, worker: { format: 'es' },
    plugins: [tailwindcss(), { name: 'new-chat-transport', enforce: 'pre', resolveId(id, importer) {
      if (/\/desktop-stream-manager(?:\.ts)?$/.test(id) && !importer?.endsWith('/chat-recovery-transport.ts')) return fileURLToPath(new URL('./fixtures/chat-recovery-transport.ts', import.meta.url));
    } }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/chat-recovery-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'NewChatTest', fileName: () => 'renderer.js' },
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
      const win = new BrowserWindow({ show: false, width: 1100, height: 800, webPreferences: { backgroundThrottling: false } });
      const errors = [];
      win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
      const read = async code => { try { return await win.webContents.executeJavaScript(code, true); } catch (error) {
        console.error('Renderer script:', code, errors.join('\\n')); throw error;
      } };
      const settle = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const wait = async code => { const end = Date.now() + 10000; while (!await read(code)) {
        if (Date.now() >= end) console.error(await read('JSON.stringify({ requests: window.chatRecovery.requests, unexpected: window.chatRecovery.unexpectedRequests, text: document.body.textContent.slice(-1800) })'));
        assert.ok(Date.now() < end, code + '\\n' + errors.join('\\n')); await new Promise(r => setTimeout(r, 25));
      } };
      // Sends through the real composer: types the prompt (unless only Enter is
      // wanted, to submit the draft already there) and presses Enter.
      const submit = async (text = 'Review this project') => {
        win.webContents.debugger.attach('1.3');
        try {
          await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
          await read(editor + '.focus()');
          if (text !== null) {
            await read('document.execCommand("selectAll")');
            await win.webContents.debugger.sendCommand('Input.insertText', { text });
            await settle();
          }
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
          win.webContents.sendInputEvent({ type: 'char', keyCode: '\\r' });
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
          await settle();
          await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
        } finally {
          win.webContents.debugger.detach();
        }
      };
      await win.loadFile(${JSON.stringify(join(root, 'index.html'))}, { hash: 'new-chat' });
      await wait('!!document.querySelector("[data-new-chat-composer-anchor]")');
      const editor = 'document.querySelector("[contenteditable=true]")';
      const send = 'document.querySelector(".cairnly-chat-composer-send")';
      await read('window.chatRecovery.navigate("/workspace/local-project/chat/new")');
      await settle();
      const composerReady = '!!document.querySelector("[data-new-chat-composer-anchor]")';
      await wait(composerReady);
      await read('window.chatRecovery.twoLocalProjects()');
      const secondProject = 'Array.from(document.querySelectorAll("[role=menuitem]")).find(e => e.textContent.includes("Second"))';
      const localProjectPicker = 'Array.from(document.querySelectorAll("button[aria-haspopup=menu]")).find(e => e.textContent.trim() === "Local")';
      await wait('!!' + localProjectPicker);
      await read(localProjectPicker + '.click()');
      await wait('!!' + secondProject);
      await read(secondProject + '.click()');
      await read('window.chatRecovery.setDraft("local-second", "Keep the selected project draft"); window.chatRecovery.refreshLocalProjects()');
      await wait('window.chatRecovery.pendingQueries() === 0'); await settle();
      assert.ok(await read(editor + '.textContent.includes("Keep the selected project draft")'), 'Catalog refresh must not reset a chosen project to the route project');
      await submit();
      await wait('window.chatRecovery.createdChats.length === 1');
      assert.equal(await read('window.chatRecovery.createdChats[0].url'), 'http://local.test/api/workspaces/local-second/chats', 'Send must use the picked project, not the route project');
      await read('window.chatRecovery.releaseChat(true)');
      await wait('document.body.textContent.includes("Fixture chat allocation failed")');
      assert.ok(await read('Array.from(document.querySelectorAll("button[aria-haspopup=menu]")).some(e => e.textContent.trim() === "Second")'), 'A failed send retains the selected project');
      // Restore this fixture's counters and route for its remaining ownership scenarios.
      await read('window.chatRecovery.createdChats.length = 0; window.chatRecovery.navigate("/workspace"); window.chatRecovery.setDraft("local-second", ""); window.chatRecovery.setDraft("local-project", "")');
      await settle();
      await read('window.chatRecovery.navigate("/workspace/local-project/chat/new")'); await settle();
      await read('window.chatRecovery.selectSpace("space_remote"); window.chatRecovery.navigate("/workspace/remote-project/chat/new")');
      await wait('window.chatRecovery.pendingQueries() === 0'); await settle();
      await read('window.chatRecovery.setGlobalDefaultModel("local-specific")'); await settle();
      assert.equal(await read('window.chatRecovery.globalDefaultModel()'), 'local-specific', 'New Chat on SSH must use a fallback without erasing the app-wide default');
      await read('window.chatRecovery.navigate("/settings")');
      await wait('document.body.textContent.includes("Default LLM")');
      await read('window.chatRecovery.setGlobalDefaultModel("local-specific")');
      await wait('window.chatRecovery.pendingQueries() === 0'); await settle();
      assert.equal(await read('window.chatRecovery.globalDefaultModel()'), 'local-specific', 'SSH model settings must preserve a default available only on This Mac');
      await read('window.chatRecovery.setGlobalDefaultModel(null)');
      // These regressions visit SSH settings and warm its catalog caches.
      // Start the existing cold/offline scenarios with a fresh fixture document.
      await win.loadFile(${JSON.stringify(join(root, 'index.html'))}, { hash: 'new-chat' });
      await wait('!!document.querySelector("[data-new-chat-composer-anchor]")');
      await read('window.chatRecovery.navigate("/workspace/local-project/chat/new")');
      await wait(composerReady); await settle();
      await read('window.chatRecovery.activityChats("local-project", ["needs-review"])');
      await wait('window.chatRecovery.pendingQueries() === 0'); await settle();
      const attention = 'Array.from(document.querySelectorAll("section")).find(e => e.getAttribute("aria-label") === "Needs attention")';
      assert.equal(await read('!!' + attention), false, 'A normal saved chat does not appear as an attention item');
      const commitsBeforeForeignActivity = await read('window.chatRecovery.newChatCommits()');
      assert.ok(commitsBeforeForeignActivity > 0, 'The real New Chat tree is profiled');
      await read('window.chatRecovery.activityPlan("remote-project", "needs-review", true)'); await settle();
      assert.equal(await read('window.chatRecovery.newChatCommits()'), commitsBeforeForeignActivity, 'Foreign-project activity must not rerender the New Chat tree');
      await read('window.chatRecovery.activityPlan("local-project", "needs-review", true)');
      await wait(attention + '?.querySelector("[data-activity-category]")?.getAttribute("data-activity-category") === "plan.ready"');
      assert.ok(await read(attention + '.textContent.includes("Local")'), 'The attention row identifies its owning project');
      assert.equal(await read(attention + '.querySelectorAll("li").length'), 1, 'Only the active Space plan-review item appears');
      assert.ok(await read('window.chatRecovery.newChatCommits()') > commitsBeforeForeignActivity, 'Owned activity updates the real rendered list');
      await read('window.chatRecovery.activityPlan("local-project", "needs-review", false)');
      await wait('!' + attention);
      await read('window.chatRecovery.activityChats("local-project", []); window.chatRecovery.activityPlan("remote-project", "needs-review", false)');
      await read('window.chatRecovery.disconnect(); window.chatRecovery.selectSpace("space_remote"); window.chatRecovery.navigate("/workspace/remote-project/chat/new")');
      await settle();
      await read('window.chatRecovery.setDraft("remote-project", "Keep this offline draft")');
      await wait(editor + '?.textContent.includes("Keep this offline draft")');
      assert.equal(await read(send + '.disabled'), true, 'An unavailable Space must not advertise Send as an available action');
      assert.equal(await read(editor + '.isContentEditable'), true, 'A disconnected machine must not lock the draft editor');
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      await read(editor + '.focus()');
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
      win.webContents.sendInputEvent({ type: 'char', keyCode: '\\r' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
      await settle();
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
      win.webContents.debugger.detach();
      assert.deepEqual(await read('window.chatRecovery.createdChats'), [], 'Enter on an offline draft must not allocate a chat');
      assert.deepEqual(await read('window.chatRecovery.sentPrompts'), [], 'Enter on an offline draft must not send a prompt');
      assert.equal(await read(editor + '.textContent'), 'Keep this offline draft', 'An offline send attempt preserves the editable draft');
      await read('window.chatRecovery.replaceEndpoint("http://remote.test")');
      await wait('!' + send + '.disabled');
      assert.equal(await read(editor + '.textContent'), 'Keep this offline draft', 'Reconnect enables the same draft without replacing it');
      assert.deepEqual(await read('window.chatRecovery.createdChats'), [], 'Reconnect must not automatically submit the retained draft');
      await read('window.chatRecovery.setDraft("remote-project", "")');
      await read('window.chatRecovery.selectSpace("space_local"); window.chatRecovery.navigate("/workspace/local-project/chat/new"); window.chatRecovery.replaceEndpoint("http://remote.test")');
      await wait(composerReady);
      await read('window.chatRecovery.setDraft("local-project", "Keep this local draft")');
      await wait(editor + '?.textContent.includes("Keep this local draft") && !' + send + '.disabled');
      await read('window.chatRecovery.localStatus("starting")'); await settle();
      assert.equal(await read(send + '.disabled'), true, 'Local Runtime recovery uses the same visible Send admission as remote Spaces');
      assert.equal(await read(editor + '.isContentEditable'), true);
      await read('window.chatRecovery.localStatus("ready")');
      await wait('!' + send + '.disabled');
      assert.equal(await read(editor + '.textContent'), 'Keep this local draft');
      await read('window.chatRecovery.setDraft("local-project", "")');
      await submit();
      await wait('window.chatRecovery.createdChats.length === 1');
      assert.equal(await read('window.chatRecovery.createdChats[0].url'), 'http://local.test/api/workspaces/local-project/chats');
      await read('window.chatRecovery.selectSpace("space_remote"); window.chatRecovery.navigate("/workspace/remote-project/chat/new")');
      await settle();
      await read('window.chatRecovery.releaseChat()');
      await settle();
      assert.equal(await read('window.chatRecovery.href()'), '/workspace/remote-project/chat/new');
      assert.deepEqual(await read('window.chatRecovery.sentPrompts'), [], 'Superseded local allocation cannot send or navigate');
      await submit();
      await wait('window.chatRecovery.createdChats.length === 2');
      assert.equal(await read('window.chatRecovery.createdChats[1].url'), 'http://remote.test/api/workspaces/remote-project/chats');
      await read('window.chatRecovery.replaceEndpoint("http://replacement.test")');
      await settle();
      await read('window.chatRecovery.releaseChat()');
      await settle();
      assert.deepEqual(await read('window.chatRecovery.sentPrompts'), [], 'A replacement tunnel revokes queued setup');
      await submit();
      await wait('window.chatRecovery.createdChats.length === 3');
      await read('window.chatRecovery.login("bob")');
      await settle();
      await read('window.chatRecovery.releaseChat()');
      await settle();
      assert.deepEqual(await read('window.chatRecovery.sentPrompts'), [], 'Another account cannot inherit an allocated Chat');
      await submit();
      await wait('window.chatRecovery.createdChats.length === 4');
      assert.equal(await read('window.chatRecovery.createdChats[3].accountId'), 'bob');
      await read('window.chatRecovery.releaseChat()');
      await wait('window.chatRecovery.sentPrompts.length === 1');
      await wait('window.chatRecovery.href() === "/workspace/remote-project/chat/created-4"');
      assert.equal(await read('window.chatRecovery.sentPrompts[0].url'), 'http://replacement.test');
      await read('window.chatRecovery.emptyLocalSpace(); window.chatRecovery.selectSpace("space_local"); window.chatRecovery.navigate("/workspace")');
      await settle();
      await submit();
      await wait('window.chatRecovery.starterPacks.length === 1');
      assert.deepEqual(await read('window.chatRecovery.starterPacks[0]'), {
        owner: { accountId: 'bob', runtimeUrl: 'http://local.test', generation: 0 },
      });
      await read('window.chatRecovery.releaseStarter()');
      await wait('window.chatRecovery.createdChats.length === 5');
      // Registration publishes the first project while chat allocation is
      // still pending. That publication is not a new user selection.
      await settle();
      await read('window.chatRecovery.releaseChat()');
      await wait('window.chatRecovery.sentPrompts.length === 2');
      await wait('window.chatRecovery.href() === "/workspace/starter-1/chat/created-5"');
      assert.equal(await read('window.chatRecovery.sentPrompts[1].url'), 'http://local.test');

      // An admitted send is allowed to finish offscreen in its original Space.
      await read('window.chatRecovery.holdPrompt()');
      await submit();
      await wait('window.chatRecovery.createdChats.length === 6');
      await read('window.chatRecovery.releaseChat()');
      await wait('window.chatRecovery.promptPending() === 1');
      await read('window.chatRecovery.selectSpace("space_remote"); window.chatRecovery.navigate("/settings")');
      await settle();
      await read('window.chatRecovery.replyToPrompt(false)');
      await wait('window.chatRecovery.draft("starter-1", "created-6") === "Review this project"');
      assert.equal(await read('window.chatRecovery.href()'), '/settings', 'A rejected offscreen send restores the owning chat without taking focus');

      await read('window.chatRecovery.selectSpace("space_local"); window.chatRecovery.navigate("/workspace/starter-1/chat/new"); window.chatRecovery.holdPrompt()');
      await settle();
      await submit();
      await wait('window.chatRecovery.createdChats.length === 7');
      await read('window.chatRecovery.releaseChat()');
      await wait('window.chatRecovery.promptPending() === 1');
      await read('window.chatRecovery.login("charlie")');
      await settle();
      await read('window.chatRecovery.replyToPrompt(false)');
      await settle();
      assert.equal(await read('window.chatRecovery.draft("starter-1", "created-7")'), '', 'A previous account cannot restore a draft after its prompt reply arrives late');

      await read('window.chatRecovery.holdPrompt()');
      await submit();
      await wait('window.chatRecovery.createdChats.length === 8');
      await read('window.chatRecovery.releaseChat()');
      await wait('window.chatRecovery.promptPending() === 1');
      await read('window.chatRecovery.logout()');
      await settle();
      await read('window.chatRecovery.login("charlie")');
      await wait('!!document.querySelector("[data-new-chat-composer-anchor]")');
      await read('window.chatRecovery.replyToPrompt(false)');
      await settle();
      assert.equal(await read('window.chatRecovery.draft("starter-1", "created-8")'), '', 'Signing back into the same account is still a new session');

      const projectMenu = 'Array.from(document.querySelectorAll("button[aria-haspopup=menu]")).find(e => e.textContent.trim() === "General")';
      const starterItem = 'Array.from(document.querySelectorAll("[role=menuitem]")).find(e => e.textContent.trim() === "Starter fixture")';
      await read(projectMenu + '.click()');
      await wait('Array.from(document.querySelectorAll("[role=menuitem]")).some(e => e.textContent.trim() === "Templates")');
      await read('Array.from(document.querySelectorAll("[role=menuitem]")).find(e => e.textContent.trim() === "Templates").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))');
      await wait('!!' + starterItem);
      await read('window.chatRecovery.localStatus("starting")'); await settle();
      assert.equal(await read('!!' + starterItem), true, 'New Chat retains the owning Space starter-pack choices while disconnected');
      assert.equal(await read(starterItem + '.getAttribute("aria-disabled")'), 'true');
      await read('window.chatRecovery.holdTemplates(); window.chatRecovery.restartLocalGeneration(); window.chatRecovery.localStatus("ready")');
      await wait('window.chatRecovery.templatesPending() === 1');
      assert.equal(await read('!!' + starterItem), true);
      assert.equal(await read(starterItem + '.getAttribute("aria-disabled")'), 'true');
      await read('window.chatRecovery.releaseTemplates()');
      await wait(starterItem + '?.getAttribute("aria-disabled") !== "true" && !!' + starterItem);
      await read('window.chatRecovery.holdTemplates(); window.chatRecovery.login("dana")');
      await wait('window.chatRecovery.templatesPending() === 1');
      assert.equal(await read('!!' + starterItem), false, 'New Chat cannot show another account starter packs');
      await read('window.chatRecovery.releaseTemplates()');
      await wait('!!' + starterItem);
      await read(starterItem + '.click()');
      await wait('!document.querySelector("[role=menu]")');
      await read('window.chatRecovery.setDraft(null, "Keep this starter-pack draft")');
      await wait(editor + '?.textContent.includes("Keep this starter-pack draft") && !' + send + '.disabled');
      await read('window.chatRecovery.holdTemplates(); window.chatRecovery.restartLocalGeneration()');
      await wait('window.chatRecovery.templatesPending() === 1');
      assert.equal(await read(send + '.disabled'), true, 'Send is visibly unavailable while its selected starter pack is being verified');
      assert.equal(await read(editor + '.isContentEditable'), true, 'Verification must not disable draft editing');
      await submit(null);
      assert.equal(await read('window.chatRecovery.starterPacks.length'), 1, 'A selected cached starter pack cannot start setup until the new Runtime verifies it');
      assert.equal(await read('window.chatRecovery.createdChats.length'), 8);
      await read('window.chatRecovery.starterPackAvailable(false); window.chatRecovery.releaseTemplates()');
      await settle();
      await submit(null);
      assert.equal(await read('window.chatRecovery.starterPacks.length'), 1, 'A removed starter pack must not create a project after the replacement catalogue succeeds');
      assert.equal(await read('window.chatRecovery.createdChats.length'), 8, 'A removed selection must not silently fall back to an existing project');
      assert.equal(await read(send + '.disabled'), true);
      assert.ok(await read(editor + '.textContent.includes("Keep this starter-pack draft")'), 'A removed starter pack retains the prompt');
      await read(editor + '.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }))');
      await settle();
      assert.equal(await read('window.chatRecovery.starterPacks.length'), 1, 'Enter cannot bypass the unavailable starter-pack guard');
      const chooseProject = 'Array.from(document.querySelectorAll("[role=alert] button")).find(e => e.textContent.trim() === "Choose project")';
      await wait('!!' + chooseProject);
      assert.match(await read('document.querySelector("[role=alert]").textContent'), /Starter fixture.*This Mac/, 'The recovery notice identifies the unavailable choice and its machine');
      win.setSize(620, 800); await settle();
      assert.equal(await read('(() => { const alert = document.querySelector("[role=alert]"); const box = alert.getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth && alert.scrollWidth <= alert.clientWidth; })()'), true, 'Recovery copy and its action fit a narrow New Chat surface');
      if (process.env.CAIRNLY_NEW_CHAT_SCREENSHOT) await require('node:fs/promises').writeFile(process.env.CAIRNLY_NEW_CHAT_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
      // Exercise the recovery action using actual keyboard input in the hidden
      // isolated Electron window, not a click handler called by the fixture.
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      await read(chooseProject + '.focus()');
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
      win.webContents.sendInputEvent({ type: 'char', keyCode: '\\r' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
      await wait('!!document.querySelector("[role=menu]")');
      assert.ok(await read('Array.from(document.querySelectorAll("[role=menuitem]")).some(e => e.textContent.trim() === "General")'), 'The recovery action opens real project choices');
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await wait('!document.querySelector("[role=menu]")');
      assert.ok(await read('document.activeElement?.textContent.includes("Starter fixture")'), 'Closing recovery returns keyboard focus to the project selector');
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false });
      win.webContents.debugger.detach();
      win.setSize(1100, 800); await settle();
      await read('window.chatRecovery.starterPackAvailable(true); window.chatRecovery.invalidateTemplates()');
      await wait('!' + send + '.disabled');
      assert.equal(await read('!!' + chooseProject), false, 'A verified restored pack clears the warning without requiring reselection');
      // Press Enter before React renders the fetching state. The submission
      // handler must consult the current query, not its previous render.
      await read('window.chatRecovery.holdTemplates(); window.chatRecovery.invalidateTemplates(); ' + editor + '.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }))');
      await wait('window.chatRecovery.templatesPending() === 1');
      await settle();
      assert.equal(await read('window.chatRecovery.starterPacks.length'), 1, 'A synchronously started refresh revokes starter-pack submission immediately');
      assert.ok(await read('Array.from(document.querySelectorAll("[role=status]")).some(e => e.textContent.includes("Checking starter packs on This Mac"))'), 'A same-generation refresh explains why the retained choice cannot send yet');
      await read('window.chatRecovery.releaseTemplates()');
      await wait('!' + send + '.disabled');
      await read(send + '.click()');
      await wait('window.chatRecovery.starterPacks.length === 2');
      assert.equal(await read('window.chatRecovery.starterPacks[1].category'), 'general', 'A restored, verified choice can create the requested starter pack');
      await read('window.chatRecovery.releaseStarter()');
      await wait('window.chatRecovery.createdChats.length === 9');
      await read('window.chatRecovery.releaseChat()');
      await wait('window.chatRecovery.href() === "/workspace/starter-2/chat/created-9"');
      assert.equal(await read('window.chatRecovery.sentPrompts.at(-1).prompt'), 'Keep this starter-pack draft', 'The retained prompt is sent after the pack is verified');
      await read(projectMenu + '.click()');
      await wait('Array.from(document.querySelectorAll("[role=menuitem]")).some(e => e.textContent.trim() === "Templates")');
      await read('Array.from(document.querySelectorAll("[role=menuitem]")).find(e => e.textContent.trim() === "Templates").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))');
      await wait('!!' + starterItem);
      await read(starterItem + '.click()');
      await wait('!document.querySelector("[role=menu]")');
      await read('window.chatRecovery.login("erin")');
      await settle();
      assert.equal(await read('Array.from(document.querySelectorAll("button[aria-haspopup=menu]")).some(e => e.textContent.trim() === "Starter fixture")'), false, 'Another account must not inherit a selected starter pack');
      await read(projectMenu + '.click()');
      const noProjectItem = 'Array.from(document.querySelectorAll("[role=menuitem]")).find(e => e.textContent.trim() === "Work in no project")';
      await wait('!!' + noProjectItem);
      await read(noProjectItem + '.click()');
      await wait('window.chatRecovery.noProjectPending() === 1');
      await read('window.chatRecovery.selectSpace("space_remote"); window.chatRecovery.navigate("/workspace/remote-project/chat/new"); window.chatRecovery.setDraft("remote-project", "Keep the remote composer available")');
      await wait(editor + '?.textContent.includes("Keep the remote composer available") && window.chatRecovery.pendingQueries() === 0');
      await settle();
      assert.equal(await read(send + '.disabled'), false, 'Local no-project creation cannot keep another Space busy');
      await read('window.chatRecovery.releaseNoProject(true)');
      await settle();
      assert.equal(await read('document.body.textContent.includes("Old local no-project creation failed")'), false, 'A late no-project error stays with its expired local intent');
      assert.deepEqual(await read('window.chatRecovery.activatedProjects'), [], 'Allocation never takes project focus or reconnects');
      assert.deepEqual(await read('window.chatRecovery.unexpectedRequests'), []);
      // Known bundled @thesvg warning, also covered by chat-recovery.test.mts.
      assert.deepEqual(errors, []);
      win.destroy(); app.quit();
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout!.on('data', chunk => { output += chunk; }); child.stderr!.on('data', chunk => { output += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output);
});
