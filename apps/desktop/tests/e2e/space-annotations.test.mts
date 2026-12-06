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

test('annotation drafts remain owned by retained Spaces without leaking overlays or late errors', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-space-annotations-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => { if (child && child.exitCode === null) child.kill('SIGKILL'); await rm(root, { recursive: true, force: true }); });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' }, plugins: [tailwindcss(), react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/space-annotations-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'SpaceAnnotationsTest', fileName: () => 'renderer.js' },
      rollupOptions: { output: { assetFileNames: asset => asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]' } },
    },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html class="dark"><head><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
  await writeFile(join(root, 'main.cjs'), `
    const { app, BrowserWindow, session } = require('electron');
    const assert = require('node:assert/strict');
    app.setPath('userData', ${JSON.stringify(join(root, 'profile'))}); app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !['file:', 'data:'].includes(new URL(details.url).protocol) }));
      const win = new BrowserWindow({ show: false, width: 900, height: 600, webPreferences: { backgroundThrottling: false } });
      const errors = [];
      win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
      const read = code => win.webContents.executeJavaScript(code, true);
      const wait = async code => { const end = Date.now() + 5000; while (!await read(code)) { assert.ok(Date.now() < end, code + '\\n' + errors.join('\\n')); await new Promise(r => setTimeout(r, 20)); } };
      const input = 'document.querySelector("[data-open] [data-annotation-composer] textarea")';
      const type = async value => read('var editor = ' + input + '; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, ' + JSON.stringify(value) + '); editor.dispatchEvent(new Event("input", { bubbles: true }));');
      const visible = async next => {
        await read('window.annotationSpaces.visible(' + next + ')');
        await wait('document.querySelector("[data-pane=first]").hidden === ' + !next);
        await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        const escaping = await read('Array.from(document.querySelectorAll("[data-slot=popover-content][data-closed]")).filter(e => e.getBoundingClientRect().width > 0).map(e => ({ hidden: e.hidden, attributes: e.getAttributeNames().map(name => [name, e.getAttribute(name)]), text: e.textContent.slice(0, 200) }))');
        assert.deepEqual(escaping, [], 'Hidden Space editors must not fade their text over the active Space');
      };
      await win.loadFile(${JSON.stringify(join(root, 'index.html'))});
      await wait('!!window.annotationSpaces');
      const chipPreview = 'document.querySelector("[data-annotation-chip-preview][data-open]")';
      await read('var retainedChip = document.querySelector("[data-pane=first] [data-annotation-chip-trigger]"); retainedChip.click()');
      await wait(chipPreview + '?.textContent.includes("Retained first attachment comment")');
      await visible(false);
      assert.equal(await read('!!' + chipPreview), false, 'Attachment previews must close when their retained Space becomes hidden');
      await read('document.querySelector("[data-pane=second] [data-annotation-chip-trigger]").click()');
      await wait(chipPreview + '?.textContent.includes("Retained second attachment comment")');
      await visible(true);
      assert.equal(await read('!!' + chipPreview), false, 'Returning to a Space must not reopen read-only previews from either machine');
      assert.equal(await read('retainedChip === document.querySelector("[data-pane=first] [data-annotation-chip-trigger]")'), true, 'Dismissing previews must not remount retained attachments');
      assert.equal(await read('document.querySelector("[data-pane=first] textarea").value'), 'Keep first chat');
      await read('retainedChip.click()');
      await wait(chipPreview + '?.textContent.includes("Retained first attachment comment")');
      await read('retainedChip.click()');
      await wait('!' + chipPreview);
      await read('document.querySelector("[data-pane=first] [data-whole]").click()');
      await wait('!!' + input);
      await type('Unfinished first annotation');
      await visible(false);
      assert.equal(await read('!!document.querySelector("[data-slot=popover-content][data-open]")'), false, 'Leaving a Space must hide its annotation editor');
      await visible(true);
      await wait('!!' + input);
      assert.equal(await read(input + '.value'), 'Unfinished first annotation', 'Returning to the Space resumes its unfinished comment');
      await read('window.annotationSpaces.holdStage(); var form = ' + input + '.closest("form"); form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));');
      assert.equal(await read('window.annotationSpaces.requests.length'), 1, 'Two immediate submissions stage only one reference');
      await visible(false);
      await read('document.querySelector("[data-pane=second] [data-whole]").click()');
      await wait('!!' + input);
      await type('Second Space comment');
      await read('window.annotationSpaces.releaseStages(false)');
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await read(input + '.value'), 'Second Space comment');
      assert.equal(await read('!!document.querySelector("[data-sonner-toast]")'), false, 'A background failure cannot toast over another Space');
      await visible(true);
      await wait('!!' + input);
      assert.equal(await read(input + '.value'), 'Unfinished first annotation');
      await wait('Array.from(document.querySelectorAll("[data-open] [role=alert]")).some(e => e.textContent.includes("Staging failed"))');
      assert.equal(await read('(() => { var alert = document.querySelector("[data-open] [role=alert]"); var range = document.createRange(); range.selectNodeContents(alert); var text = range.getBoundingClientRect(); var form = alert.closest("form").getBoundingClientRect(); return text.left >= form.left + 8 && text.right <= form.right - 8; })()'), true, 'Inline failure text keeps a readable gutter within the comment editor');
      if (process.env.CAIRNLY_SPACE_ANNOTATIONS_SCREENSHOT) {
        await read('Promise.all(document.getAnimations().filter(a => a.effect.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => {})))');
        await require('node:fs/promises').writeFile(process.env.CAIRNLY_SPACE_ANNOTATIONS_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
      }
      await read(input + '.closest("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))');
      await wait('!' + input);
      assert.deepEqual(await read('window.annotationSpaces.requests.map(r => [r.paneId, r.request.comment])'), [['first', 'Unfinished first annotation'], ['first', 'Unfinished first annotation']]);
      await visible(false);
      await wait('!!' + input);
      assert.equal(await read(input + '.value'), 'Second Space comment', 'Completing the original request cannot close another Space editor');
      await read('document.querySelector("[data-open] button[aria-label=Cancel]").click()');
      await wait('!' + input);
      await visible(true);
      await read('document.querySelector("[data-pane=first] [data-annotation-highlight-marker]").click()');
      await wait('!!document.querySelector("[data-open] [data-annotation-comment-preview]")');
      await read('document.querySelector("[data-open] [data-annotation-comment-preview] button").click()');
      await wait('!!' + input);
      await type('Edited retained comment');
      await visible(false);
      assert.equal(await read('!!document.querySelector("[data-slot=popover-content][data-open]")'), false, 'Editing a saved annotation must not leak its portal into another Space');
      await visible(true);
      await wait('!!' + input);
      assert.equal(await read(input + '.value'), 'Edited retained comment');
      await read('document.querySelector("[data-open] button[aria-label=Cancel]").click()');
      await wait('!!document.querySelector("[data-open] [data-annotation-comment-preview]")');
      await visible(false);
      await visible(true);
      assert.equal(await read('!!document.querySelector("[data-slot=popover-content][data-open]")'), false, 'Read-only comment previews are dismissed rather than restored');
      await read('var text = document.querySelector("[data-pane=first] [data-selection-text]"); var range = document.createRange(); range.selectNodeContents(text); var selected = window.getSelection(); selected.removeAllRanges(); selected.addRange(range); text.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));');
      await wait('!!document.querySelector("[data-open] [data-selection-annotation-action]")');
      await read('document.querySelector("[data-open] [data-selection-annotation-action]").click()');
      await wait('!!' + input);
      await type('Selected text draft');
      await visible(false);
      assert.equal(await read('!!document.querySelector("[data-slot=popover-content][data-open]")'), false, 'Text-selection editors must hide with their owning Space');
      await visible(true);
      await wait('!!' + input);
      assert.equal(await read(input + '.value'), 'Selected text draft');
      await read('document.querySelector("[data-open] button[aria-label=Cancel]").click()');
      await wait('!' + input);
      for (const success of [true, false]) {
        await read('window.annotationSpaces.holdPreparation(); document.querySelector("[data-pane=first] [data-whole]").click()');
        await wait('window.annotationSpaces.preparationCount() === 1');
        await visible(false);
        await read('window.annotationSpaces.releasePreparation(' + success + ')');
        await visible(true);
        assert.equal(await read('!!document.querySelector("[data-slot=popover-content][data-open]")'), false, 'Leaving during preparation invalidates both late success and failure');
        assert.equal(await read('!!document.querySelector("[data-sonner-toast]")'), false);
      }
      for (const success of [true, false]) {
        await read('document.querySelector("[data-pane=first] [data-whole]").click()');
        await wait('!!' + input);
        await type('Old owner draft');
        await read('window.annotationSpaces.holdStage(); ' + input + '.closest("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))');
        await wait('window.annotationSpaces.stageCount() === 1');
        await read('window.annotationSpaces.replace()');
        await wait('!' + input);
        await read('document.querySelector("[data-pane=first] [data-whole]").click()');
        await wait('!!' + input);
        await type('New owner draft');
        await read('window.annotationSpaces.releaseStages(' + success + ')');
        await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        assert.equal(await read(input + '.value'), 'New owner draft', 'A disposed draft cannot close its replacement');
        assert.equal(await read('!!document.querySelector("[data-open] [role=alert], [data-sonner-toast]")'), false, 'A disposed draft cannot report errors on its replacement');
        await read('document.querySelector("[data-open] button[aria-label=Cancel]").click()');
        await wait('!' + input);
      }
      assert.deepEqual(errors, []);
      console.log('SPACE_ANNOTATIONS_OK'); app.quit();
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  new Script(await readFile(join(root, 'main.cjs'), 'utf8'));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout?.on('data', value => { output += value; }); child.stderr?.on('data', value => { output += value; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output); assert.match(output, /SPACE_ANNOTATIONS_OK/);
});
