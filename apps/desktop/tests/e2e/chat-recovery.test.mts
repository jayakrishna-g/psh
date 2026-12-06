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

test('chat recovery retries only the affected chat without reloading retained Spaces', { timeout: 90_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-chat-recovery-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => { if (child && child.exitCode === null) child.kill('SIGKILL'); await rm(root, { recursive: true, force: true }); });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' },
    worker: { format: 'es' },
    plugins: [tailwindcss(), { name: 'chat-recovery-transport', enforce: 'pre', resolveId(id, importer) {
      if (/\/desktop-stream-manager(?:\.ts)?$/.test(id) && !importer?.endsWith('/chat-recovery-transport.ts')) return fileURLToPath(new URL('./fixtures/chat-recovery-transport.ts', import.meta.url));
    } }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/chat-recovery-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'ChatRecoveryTest', fileName: () => 'renderer.js' },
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
      const errors = []; let loads = 0;
      win.webContents.on('did-finish-load', () => { loads += 1; });
      win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
      const read = async code => {
        try { return await win.webContents.executeJavaScript(code, true); }
        catch (error) { console.error('Renderer script:', code, errors.join('\\n')); throw error; }
      };
      const wait = async code => { const end = Date.now() + 10000; while (!await read(code)) { if (Date.now() >= end) console.error(await read('JSON.stringify({ requests: window.chatRecovery.requests, joins: window.chatRecovery.joins, hydration: window.chatRecovery.hydration?.("remote-chat"), text: document.body.textContent.slice(-1500) })')); assert.ok(Date.now() < end, code + '\\n' + errors.join('\\n')); await new Promise(r => setTimeout(r, 25)); } };
      await win.loadFile(${JSON.stringify(join(root, 'index.html'))});
      await wait('window.chatRecovery.hydration?.("remote-chat")?.state === "error"');
      await wait('Array.from(document.querySelectorAll("button")).some(e => e.textContent.trim() === "Retry")');
      await read('window.chatRecovery.fail(false); window.chatRecovery.marker = "do not reload"; var retryButton = Array.from(document.querySelectorAll("button")).find(e => e.textContent.trim() === "Retry"); retryButton.click(); retryButton.click();');
      const end = Date.now() + 10000;
      while (loads === 1 && !await read('window.chatRecovery.loaded?.("remote-chat") === "Loaded remote-chat"')) { assert.ok(Date.now() < end, errors.join('\\n')); await new Promise(r => setTimeout(r, 25)); }
      assert.equal(loads, 1, 'Retry must not reload the application or dispose retained Spaces');
      assert.equal(await read('window.chatRecovery.marker'), 'do not reload');
      assert.equal(await read('window.chatRecovery.requests.filter(url => new URL(url).pathname.endsWith("/remote-project/chats/remote-chat")).length'), 2, 'Retry refetches the failed chat once');
      assert.ok(await read('window.chatRecovery.requests.filter(url => new URL(url).pathname.endsWith("/remote-project/chats/remote-chat")).every(url => new URL(url).searchParams.has("turns"))'), 'Opening a chat reads only its newest turns');
      await wait('document.body.textContent.includes("Loaded remote-chat")');
      await read('window.chatRecovery.desktop({ gatewayReachable: false })');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('Array.from(document.querySelectorAll("[role=img][aria-label]")).some(e => e.getAttribute("aria-label").includes("Cairnly services are not responding"))'), false, 'A remote composer must not inherit local gateway health');
      await read('window.chatRecovery.desktop({ gatewayReachable: true })');
      await read('window.chatRecovery.localStatus("error")');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('document.body.textContent.includes("Loaded remote-chat")'), true, 'A remote chat must not disappear because the local runtime is unavailable');
      await read('window.chatRecovery.localStatus("ready"); window.chatRecovery.disconnect()');
      await wait('!!document.querySelector("[data-space-connection=disconnected]")');
      assert.equal(await read('document.body.textContent.includes("Loaded remote-chat")'), true, 'Disconnect retains the saved chat with its own machine notice');
      await read('window.chatRecovery.fail(true, "cold-chat"); window.chatRecovery.replaceEndpoint("http://remote-new.test"); window.chatRecovery.showChat("cold-chat")');
      await wait('window.chatRecovery.hydration("cold-chat")?.state === "error"');
      await wait('document.body.textContent.includes("Build")');
      if (process.env.CAIRNLY_CHAT_RECOVERY_SCREENSHOT) {
        win.setContentSize(440, 650);
        await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        assert.equal(await read('document.documentElement.scrollWidth <= innerWidth'), true, 'Cold recovery fits a narrow window');
        await require('node:fs/promises').writeFile(process.env.CAIRNLY_CHAT_RECOVERY_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
        win.setContentSize(1000, 700);
      }
      await read('window.chatRecovery.disconnect()');
      await wait('!!document.querySelector("[data-space-connection=disconnected]")');
      assert.equal(await read('document.querySelector("[data-space-connection]").textContent.includes("Build")'), true, 'A cold failed chat names its owning Space, not the active local machine');
      assert.equal(await read('Array.from(document.querySelectorAll("button")).some(e => e.textContent.trim() === "Retry")'), false, 'Disconnected chat reads defer to machine recovery instead of offering a dead Retry');
      assert.equal(await read('document.body.textContent.includes("Chat record temporarily unavailable")'), false, 'Disconnect does not retain an unrelated raw read error');
      const offlineRequests = await read('window.chatRecovery.requests.length');
      await read('window.chatRecovery.showChat("cold-offline")');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('window.chatRecovery.requests.length'), offlineRequests, 'Opening an uncached offline chat performs no requests');
      assert.equal(await read('!!document.querySelector("[data-space-connection=disconnected]")'), true, 'An uncached offline chat offers the shared machine recovery');
      await read('window.chatRecovery.replaceEndpoint("http://remote-final.test")');
      await wait('document.body.textContent.includes("Loaded cold-offline")');
      await read('window.chatRecovery.hold("replacement-chat"); window.chatRecovery.showChat("replacement-chat")');
      await wait('window.chatRecovery.requests.some(url => url.split("?")[0] === "http://remote-final.test/api/workspaces/remote-project/chats/replacement-chat")');
      await read('window.chatRecovery.replaceEndpoint("http://replacement.test")');
      await wait('document.body.textContent.includes("Loaded replacement-chat")');
      await read('window.chatRecovery.release("replacement-chat", "Stale tunnel response", "http://remote-final.test")');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('window.chatRecovery.loaded("replacement-chat")'), 'Loaded replacement-chat', 'A replaced endpoint cannot overwrite the current chat');
      await read('window.chatRecovery.fail(true, "paired-chat"); window.chatRecovery.duplicate(true); window.chatRecovery.showChat("paired-chat")');
      await wait('Array.from(document.querySelectorAll("button")).filter(e => e.textContent.trim() === "Retry").length === 2');
      assert.equal(await read('window.chatRecovery.requests.filter(url => new URL(url).pathname.endsWith("/chats/paired-chat")).length'), 1, 'Two panes coalesce the initial chat read');
      assert.equal(await read('document.body.textContent.includes("Chat record temporarily unavailable")'), false, 'Raw failure details are collapsed by default');
      await read('Array.from(document.querySelectorAll("button")).find(e => e.textContent.trim() === "Details").click()');
      await wait('document.body.textContent.includes("Chat record temporarily unavailable")');
      await read('window.chatRecovery.fail(false, "paired-chat"); var retries = Array.from(document.querySelectorAll("button")).filter(e => e.textContent.trim() === "Retry"); retries.forEach(button => button.click())');
      await wait('Array.from(document.querySelectorAll("main > section")).every(section => section.textContent.includes("Loaded paired-chat"))');
      assert.equal(await read('window.chatRecovery.requests.filter(url => new URL(url).pathname.endsWith("/chats/paired-chat")).length'), 2, 'Retry from two panes starts only one new read');
      await read('window.chatRecovery.hold("surviving-pane"); window.chatRecovery.showChat("surviving-pane")');
      await wait('window.chatRecovery.requests.some(url => new URL(url).pathname.endsWith("/chats/surviving-pane"))');
      await read('window.chatRecovery.primary(false)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      await read('window.chatRecovery.release("surviving-pane", "Retained sibling chat")');
      await wait('document.body.textContent.includes("Retained sibling chat")');
      assert.equal(await read('window.chatRecovery.requests.filter(url => new URL(url).pathname.endsWith("/chats/surviving-pane")).length'), 1, 'Disposing the first consumer must not cancel hydration for the retained sibling');
      await read('window.chatRecovery.primary(true); window.chatRecovery.duplicate(false)');
      await read('window.chatRecovery.hold("logout-chat", "http://local.test", "local-project"); window.chatRecovery.showChat("logout-chat", "local-project")');
      await wait('window.chatRecovery.requests.some(url => new URL(url).pathname.endsWith("/local-project/chats/logout-chat"))');
      await read('window.chatRecovery.logout()');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      await read('window.chatRecovery.release("logout-chat", "Previous account transcript", "http://local.test", "local-project")');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('window.chatRecovery.loaded("logout-chat", "local-project")'), undefined, 'Late local hydration after logout cannot repopulate the cleared chat cache');
      await read('window.chatRecovery.login("alice")');
      await wait('document.body.textContent.includes("Loaded logout-chat")');
      await read('window.chatRecovery.hold("session-chat", "http://local.test", "local-project"); window.chatRecovery.showChat("session-chat", "local-project")');
      await wait('window.chatRecovery.requests.filter(url => new URL(url).pathname.endsWith("/local-project/chats/session-chat")).length === 1');
      await read('window.chatRecovery.logout()');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      await read('window.chatRecovery.login("alice")');
      await wait('window.chatRecovery.requests.filter(url => new URL(url).pathname.endsWith("/local-project/chats/session-chat")).length === 2');
      await wait('document.body.textContent.includes("Loaded session-chat")');
      await read('window.chatRecovery.release("session-chat", "Previous login transcript", "http://local.test", "local-project")');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('window.chatRecovery.loaded("session-chat", "local-project")'), 'Loaded session-chat', 'A new login must never join an earlier session read, even for the same account and URL');
      await read('window.chatRecovery.selectSpace("space_remote"); window.chatRecovery.desktop({ gatewayReachable: false })');
      await wait('Array.from(document.querySelectorAll("[role=img][aria-label]")).some(e => e.getAttribute("aria-label").includes("Cairnly services are not responding"))');
      await read('window.chatRecovery.localStatus("starting")');
      await wait('!!document.querySelector("[data-space-connection=connecting]")');
      assert.equal(await read('Array.from(document.querySelectorAll("[role=img][aria-label]")).some(e => e.getAttribute("aria-label").includes("Cairnly services are not responding"))'), false, 'Local startup uses the machine notice, not a stale gateway warning');
      // Logout clears the real transport registry. Reconnect the remote machine
      // explicitly before testing a new chat in the replacement login session.
      await read('window.chatRecovery.localStatus("ready"); window.chatRecovery.replaceEndpoint("http://background.test"); window.chatRecovery.showChat("background-chat")');
      await wait('window.chatRecovery.loaded("background-chat") === "Loaded background-chat"');
      await read('window.chatRecovery.streamText("background-chat", "Visible answer")');
      const backgroundBubble = 'document.querySelector(' + JSON.stringify('[data-primary-chat] [data-message-id="background-answer"]') + ')';
      await wait(backgroundBubble + '?.textContent.includes("Visible answer")');
      await read('window.chatRecovery.duplicate(true)');
      await wait('document.querySelectorAll(' + JSON.stringify('[data-message-id="background-answer"]') + ').length === 2');
      await read('window.chatRecovery.primaryVisible(false)');
      await wait('document.querySelector("[data-primary-chat]").hidden');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      // The virtualizer may remove off-screen rows entirely. If it retains one,
      // it must stay quiet; either way the shared stream must continue below.
      const hiddenText = await read(backgroundBubble + '?.textContent ?? null');
      await read('var working = Array.from(document.querySelectorAll("[data-primary-chat] [role=status]")).find(e => e.getAttribute("aria-hidden") === "false"); window.chatRecovery.workingMutations = 0; var workingObserver = new MutationObserver(records => { window.chatRecovery.workingMutations += records.length; }); workingObserver.observe(working, { subtree: true, childList: true, attributes: true, characterData: true });');
      const hiddenElapsed = await read('working.querySelector(".tabular-nums").textContent');
      await read('new Promise(resolve => setTimeout(resolve, 1200))');
      assert.equal(await read('window.chatRecovery.workingMutations'), 0, 'Hidden Working animation and elapsed timer must stop updating DOM');
      for (const text of ['Visible answer one', 'Visible answer one two', 'Visible answer one two latest']) {
        await read('window.chatRecovery.streamText("background-chat", ' + JSON.stringify(text) + ')');
        assert.equal(await read('window.chatRecovery.streamingContent("background-chat")'), text, 'Each delta reaches the shared store while the primary pane is hidden');
        await wait('Array.from(document.querySelectorAll(' + JSON.stringify('main > section:not([data-primary-chat]) [data-message-id="background-answer"]') + ')).some(e => e.textContent.includes(' + JSON.stringify(text) + '))');
        assert.equal(await read(backgroundBubble + '?.textContent ?? null'), hiddenText, 'A hidden retained bubble does not render every stream delta');
      }
      assert.equal(await read('window.chatRecovery.streamingContent("background-chat")'), 'Visible answer one two latest', 'Hiding a retained view must not pause the shared stream');
      await read('workingObserver.disconnect(); window.chatRecovery.primaryVisible(true)');
      await wait(backgroundBubble + '?.textContent.includes("Visible answer one two latest")');
      await wait('working.querySelector(".tabular-nums").textContent !== ' + JSON.stringify(hiddenElapsed));
      await read('window.chatRecovery.workingMutations = 0; workingObserver.observe(working.querySelector("svg"), { subtree: true, attributes: true });');
      await wait('window.chatRecovery.workingMutations > 0');
      await read('workingObserver.disconnect()');
      await read('window.chatRecovery.primaryVisible(false)');
      await wait('document.querySelector("[data-primary-chat]").hidden');
      await read('window.chatRecovery.streamText("background-chat", "Completed while hidden", true)');
      await read('window.chatRecovery.primaryVisible(true)');
      await wait(backgroundBubble + '?.textContent.includes("Completed while hidden")');
      await read('window.chatRecovery.duplicate(false)');
      await wait('!!document.querySelector("[data-primary-chat] [data-slot=message-scroller-button][data-active=false]")');
      assert.equal(await read('document.querySelector("[data-primary-chat] [data-slot=message-scroller-button][data-active=false]").inert'), true, 'An invisible scroll button must be inert, not just transparent');
      // Retaining a chat must not retain its portalled controls over the next
      // page or Space. Exercise the production composer, not a mock dialog.
      await read('window.chatRecovery.duplicate(true)');
      await wait('document.querySelectorAll("main > section").length === 2');
      // Transcript rows are virtualized. Exercise the real message owner, not
      // only an annotation component that the fixture promises to keep mounted.
      await read('var passage = ' + backgroundBubble + '.querySelector("p"); var range = document.createRange(); range.selectNodeContents(passage); var selected = window.getSelection(); selected.removeAllRanges(); selected.addRange(range); passage.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));');
      await wait('!!document.querySelector("[data-open] [data-selection-annotation-action]")');
      await read('document.querySelector("[data-open] [data-selection-annotation-action]").click()');
      const annotationInput = 'document.querySelector("[data-open] [data-annotation-composer] textarea")';
      await wait('!!' + annotationInput);
      await read('var annotation = ' + annotationInput + '; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(annotation, "Keep this transcript comment"); annotation.dispatchEvent(new Event("input", { bubbles: true }));');
      await read('window.chatRecovery.primaryVisible(false)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!' + annotationInput), false, 'The transcript editor cannot float above another Space');
      await read('window.chatRecovery.primaryVisible(true)');
      await wait(backgroundBubble + '?.textContent.includes("Completed while hidden")');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read(annotationInput + '?.value'), 'Keep this transcript comment', 'A Space switch must retain a draft inside the real virtualized transcript');
      await read('document.querySelector("[data-open] button[aria-label=Cancel]").click()');
      await wait('!' + annotationInput);
      const toolsButton = 'Array.from(document.querySelectorAll("[data-primary-chat] button")).find(e => e.getAttribute("aria-label") === "Tools & Skills")';
      await read(toolsButton + '.click()');
      await wait('!!document.querySelector("[role=dialog][data-open]")');
      await read('window.chatRecovery.primaryVisible(false)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!document.querySelector("[role=dialog][data-open]")'), false, 'Hiding a retained pane closes its portalled dialog');
      assert.notEqual(await read('document.getElementById("root").getAttribute("aria-hidden")'), 'true', 'Leaving the dialog owner immediately restores accessibility to the visible pane');
      await read('window.chatRecovery.primaryVisible(true)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!document.querySelector("[role=dialog][data-open]")'), false, 'Returning to a Space must not reopen a dismissed dialog');
      const modelButton = 'Array.from(document.querySelectorAll("[data-primary-chat] button")).find(e => e.getAttribute("aria-label") === "Select model")';
      await read(modelButton + '.click()');
      await wait('!!document.querySelector("[role=menu][data-open]")');
      await read('window.chatRecovery.primaryVisible(false)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!document.querySelector("[role=menu][data-open]")'), false, 'Hiding a retained pane closes its model menu');
      await read('window.chatRecovery.primaryVisible(true)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!document.querySelector("[role=menu][data-open]")'), false, 'Returning to a Space does not reopen its old model menu');
      const addContextButton = 'Array.from(document.querySelectorAll("[data-primary-chat] button")).find(e => e.getAttribute("aria-label") === "Add context")';
      await read(addContextButton + '.click()');
      await wait('!!document.querySelector("[role=menu][data-open]")');
      await read('window.chatRecovery.primaryVisible(false)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!document.querySelector("[role=menu][data-open]")'), false, 'Uncontrolled attachment menus also close with their retained pane');
      await read('window.chatRecovery.primaryVisible(true)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!document.querySelector("[role=menu][data-open]")'), false, 'Uncontrolled menus reset instead of reopening on Space return');
      await read('document.querySelector("[data-primary-chat] [role=combobox]").click()');
      await wait('!!document.querySelector("[data-slot=select-content][data-open]")');
      await read('window.chatRecovery.primaryVisible(false)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!document.querySelector("[data-slot=select-content][data-open]")'), false, 'Mode selectors cannot remain interactive above another Space');
      await read('window.chatRecovery.primaryVisible(true)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!document.querySelector("[data-slot=select-content][data-open]")'), false, 'Returning to a Space does not reopen the previous mode selector');
      // Read-only previews are portals too. Retaining the owner must not leave
      // its tooltip or compaction summary floating above another Space.
      win.webContents.debugger.attach('1.3');
      await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      const contextButton = 'document.querySelector(' + JSON.stringify('[data-primary-chat] button[aria-label^="Token consumption:"]') + ')';
      await wait('!!' + contextButton);
      await read(contextButton + '.focus()');
      await wait('!!document.querySelector("[role=tooltip]")');
      await read('window.chatRecovery.primaryVisible(false)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const retainedTooltips = await read('Array.from(document.querySelectorAll("[role=tooltip]:not([data-closed])")).map(e => ({ text: e.textContent, state: e.closest("[data-state]")?.getAttribute("data-state"), animatedState: e.closest("[data-state]") && getComputedStyle(e.closest("[data-state]")).animationName }))');
      assert.equal(retainedTooltips.length, 0, 'A hidden retained composer must dismiss its context tooltip: ' + JSON.stringify(retainedTooltips));
      await wait('!document.querySelector("[role=tooltip]")');
      await read('window.chatRecovery.primaryVisible(true)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!document.querySelector("[role=tooltip]")'), false, 'Returning must not reopen the old tooltip');
      await read(contextButton + '.click()');
      await wait('Array.from(document.querySelectorAll("[role=dialog][data-open]")).some(e => e.textContent.includes("Context window"))');
      await read('window.chatRecovery.primaryVisible(false)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!document.querySelector("[role=dialog][data-open]")'), false, 'Context details must not float above a different Space');
      await read('window.chatRecovery.primaryVisible(true)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!document.querySelector("[role=dialog][data-open]")'), false, 'Returning must not reopen old context details');
      await read('window.chatRecovery.compactChat("background-chat", "Retained machine summary")');
      const summaryTrigger = 'document.querySelector(' + JSON.stringify('[data-primary-chat] button[aria-label="Show compacted summary"]') + ')';
      const summaryPreview = 'Array.from(document.querySelectorAll("[data-slot=hover-card-content][data-open]")).find(e => e.textContent.includes("Retained machine summary"))';
      await wait('!!' + summaryTrigger);
      await read(summaryTrigger + '.focus()');
      await wait('!!' + summaryPreview);
      await read('window.chatRecovery.primaryVisible(false)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!' + summaryPreview), false, 'A hidden retained chat must dismiss its compaction summary preview');
      await read('window.chatRecovery.primaryVisible(true)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('!!' + summaryPreview), false, 'Returning must not reopen the old summary preview');
      await read(summaryTrigger + '.focus(); window.chatRecovery.primaryVisible(false)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      await read('window.chatRecovery.primaryVisible(true)');
      // Advance past this consumer's 150ms open delay: no stale focus timer may
      // reopen it after the owner has left and returned.
      await read('new Promise(resolve => setTimeout(resolve, 250))');
      assert.equal(await read('!!' + summaryPreview), false, 'Leaving before the hover delay expires must invalidate the old preview intent');
      await read('document.activeElement.blur(); window.chatRecovery.history("background-chat")');
      const viewport = 'document.querySelector("[data-primary-chat] [data-slot=message-scroller-viewport]")';
      await wait('document.querySelectorAll("[data-primary-chat] [data-message-id^=history-]").length > 0');
      await read('var viewport = ' + viewport + '; viewport.scrollTop = viewport.scrollHeight / 2; viewport.dispatchEvent(new Event("scroll"));');
      await read('new Promise(resolve => setTimeout(resolve, 200))');
      await read('var viewport = ' + viewport + '; var bounds = viewport.getBoundingClientRect(); window.retainedMessage = Array.from(document.querySelectorAll("[data-primary-chat] [data-message-id^=history-]")).find(e => { var r = e.getBoundingClientRect(); return r.top > bounds.top && r.bottom < bounds.bottom; });');
      await wait('!!window.retainedMessage');
      assert.ok(await read('document.querySelectorAll("[data-primary-chat] [data-message-id^=history-]").length') < 40, 'A long transcript still mounts only its virtual window');
      await read('var passage = window.retainedMessage.querySelector("p"); var range = document.createRange(); range.selectNodeContents(passage); var selected = window.getSelection(); selected.removeAllRanges(); selected.addRange(range); passage.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));');
      await wait('!!document.querySelector("[data-open] [data-selection-annotation-action]")');
      await read('document.querySelector("[data-open] [data-selection-annotation-action]").click()');
      await wait('!!' + annotationInput);
      await read('var annotation = ' + annotationInput + '; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(annotation, "Long transcript draft"); annotation.dispatchEvent(new Event("input", { bubbles: true }));');
      const retainedOffset = await read(viewport + '.scrollTop');
      await read('window.chatRecovery.primaryVisible(false)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read('window.retainedMessage.isConnected'), true, 'Hiding retains the measured window and its editor owner');
      await read('window.chatRecovery.primaryVisible(true)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read(annotationInput + '?.value'), 'Long transcript draft');
      assert.ok(Math.abs(await read(viewport + '.scrollTop') - retainedOffset) < 2, 'Returning preserves the transcript reading position');
      await read('window.chatRecovery.logout()');
      await wait('!document.querySelector("[data-primary-chat]")');
      await read('window.chatRecovery.login("bob"); window.chatRecovery.replaceEndpoint("http://annotation-new-account.test")');
      await wait('window.chatRecovery.loaded("background-chat") === "Loaded background-chat"');
      assert.equal(await read('!!' + annotationInput), false, 'A retained annotation draft must not survive the owning account');
      win.webContents.debugger.detach();
      // The installed @thesvg VS Code logo uses React's unsupported maskType
      // prop. Keep this known brand-asset warning separate from recovery errors.
      assert.deepEqual(errors, []);
      assert.deepEqual(await read('window.chatRecovery.unexpectedRequests'), [], 'The fixture must explicitly model every Runtime API it exercises');
      console.log('CHAT_RECOVERY_OK'); app.quit();
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  // Catch harness syntax errors here rather than hanging behind Electron's
  // native startup-error dialog.
  new Script(await readFile(join(root, 'main.cjs'), 'utf8'));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout?.on('data', value => { output += value; }); child.stderr?.on('data', value => { output += value; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output); assert.match(output, /CHAT_RECOVERY_OK/);
});
