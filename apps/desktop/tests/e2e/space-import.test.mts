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
test('Project setup retains its Space view and never lets stale work redirect or submit credentials', { timeout: 90_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-space-import-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => { if (child && child.exitCode === null) child.kill('SIGKILL'); await rm(root, { recursive: true, force: true }); });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [tailwindcss(), { name: 'import-fixture-host', enforce: 'pre',
      resolveId(id) {
        if (id.endsWith('/ui/page-header')) return '\0import-header';
        if (id.endsWith('/host-state-provider')) return '\0import-host';
        if (id.endsWith('/desktop-stream-manager')) return '\0import-stream';
      },
      load(id) {
        if (id === '\0import-header') return 'import React from "react"; export const PageHeader = ({title, onBack}) => React.createElement("header", null, React.createElement("button", { onClick: onBack }, title));';
        if (id === '\0import-host') return 'import { useSyncExternalStore } from "react"; export const useUser = () => ({ id: useSyncExternalStore(window.importTest.subscribeAccount, window.importTest.account) }); export const getHostStateSnapshot = () => ({ user: { id: window.importTest.account() }, runtimeUrl: window.importTest.localRuntimeUrl(), runtimeStatus: "ready", runtimeError: null }); export const useRuntimeUrl = () => useSyncExternalStore(window.importTest.subscribeRuntime, window.importTest.localRuntimeUrl); export const useRuntimeStatus = () => "ready"; export const useRuntimeError = () => null; export const useExperimentalFeature = () => true;';
        if (id === '\0import-stream') return 'export const desktopStreamRegistry = { updateHostEndpoint() {} };';
      },
    }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/space-import-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'ImportTest', fileName: () => 'renderer.js' },
      rollupOptions: { output: { assetFileNames: 'renderer.css' } },
    },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html class="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
  await writeFile(join(root, 'main.cjs'), `
    const { app, BrowserWindow, session } = require('electron'); const assert = require('node:assert/strict');
    app.setPath('userData', ${JSON.stringify(join(root, 'profile'))}); app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !['file:', 'data:'].includes(new URL(details.url).protocol) }));
      const win = new BrowserWindow({ show: false, width: 1000, height: 750, webPreferences: { backgroundThrottling: false } });
      const errors = []; win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
      const read = async code => { try { return await win.webContents.executeJavaScript(code, true); } catch (error) { console.error('Renderer script:', code, errors.join('\\n')); throw error; } };
      const wait = async code => { const end = Date.now() + 8000; while (!await read(code)) { assert.ok(Date.now() < end, code + '\\n' + errors.join('\\n') + '\\n' + await read('document.body.innerText')); await new Promise(resolve => setTimeout(resolve, 25)); } };
      const settled = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const edit = (id, text) => read('var input = document.getElementById(' + JSON.stringify(id) + '); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ' + JSON.stringify(text) + '); input.dispatchEvent(new Event("input", { bubbles: true }));');
      const button = 'Array.from(document.querySelectorAll("main button")).find(e => e.textContent === "Clone repo")';
      await win.loadFile(${JSON.stringify(join(root, 'index.html'))});
      await wait('document.body.innerText.includes("alice: local.test repository")');
      await edit('gitlab-project-search', 'local'); await edit('gitlab-project-clone-location', '~/Local');
      await read('document.querySelectorAll("nav button")[1].click()');
      await wait('document.querySelector("output").textContent.includes("Build")');
      await read('window.importTest.navigate("/workspace/add?step=gitlab")');
      await wait('document.body.innerText.includes("alice: remote.test repository")');
      assert.equal(await read('document.getElementById("gitlab-project-search").value'), '');
      await edit('gitlab-project-search', 'remote'); await edit('gitlab-project-clone-location', '~/Remote');
      await read('document.querySelectorAll("nav button")[0].click()');
      await wait('window.importTest.href() === "/workspace/add?step=gitlab" && document.body.innerText.includes("alice: local.test repository")');
      assert.equal(await read('document.getElementById("gitlab-project-search").value'), 'local');
      assert.equal(await read('document.getElementById("gitlab-project-clone-location").value'), '~/Local');
      await read('window.importTest.local(null)'); await settled();
      assert.equal(await read('document.body.innerText.includes("alice: local.test repository")'), true, 'A restarting local Space retains its own catalogue');
      assert.equal(await read(button + '.disabled'), true, 'A stale host-state message cannot override the Space capability revocation');
      const readsBeforeLocalRestart = await read('window.importTest.calls.length');
      await read('window.importTest.holdReads(); window.importTest.local("http://local.test")');
      await wait('window.importTest.pendingReads() > 0');
      assert.ok(await read('window.importTest.calls.length') > readsBeforeLocalRestart, 'A same-address generation starts new verification, even while old data is fresh');
      assert.equal(await read('document.body.innerText.includes("alice: local.test repository")'), true);
      assert.equal(await read(button + '.disabled'), true, 'Cached success is presentation, not authorization for the new daemon');
      await read('window.importTest.releaseReads()');
      await wait('!!' + button + ' && !' + button + '.disabled');
      assert.equal(await read('document.getElementById("gitlab-project-clone-location").value'), '~/Local');
      await read('document.querySelectorAll("nav button")[1].click()');
      await wait('document.body.innerText.includes("alice: remote.test repository")');
      assert.equal(await read('document.getElementById("gitlab-project-clone-location").value'), '~/Remote');
      await read('window.importTest.remote(null)'); await settled();
      assert.equal(await read('document.body.innerText.includes("alice: remote.test repository")'), true, 'Disconnect keeps the machine catalogue visible');
      assert.equal(await read(button + '.disabled'), true, 'Cached data is not permission to import');
      win.setSize(760, 720); await settled();
      await read('window.scrollTo(0, 0)'); await settled();
      assert.equal(await read('document.documentElement.scrollWidth <= document.documentElement.clientWidth'), true, 'The retained import view fits a narrow window');
      if (process.env.CAIRNLY_SPACE_IMPORT_SCREENSHOT) await require('node:fs/promises').writeFile(process.env.CAIRNLY_SPACE_IMPORT_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
      win.setSize(1000, 750); await settled();
      await read('window.importTest.holdReads(); window.importTest.remote("http://replacement.test")');
      await wait('window.importTest.pendingReads() > 0');
      assert.equal(await read('document.body.innerText.includes("alice: remote.test repository")'), true);
      await read('window.importTest.releaseReads()');
      await edit('gitlab-project-search', '');
      await wait('document.body.innerText.includes("alice: replacement.test repository") && !' + button + '.disabled');
      await read('window.importTest.cloned(true)');
      await wait('Array.from(document.querySelectorAll("main button")).some(e => e.textContent === "Cloned" && e.disabled)');
      await read('window.importTest.failReads(true); window.importTest.remote("http://failed.test")');
      await wait('window.importTest.failedRead()');
      await settled();
      assert.equal(await read('document.querySelector("main").innerText.includes("Fixture unavailable")'), false, 'One refresh notice replaces duplicate raw query errors');
      assert.equal(await read('document.body.innerText.includes("alice: replacement.test repository")'), true, 'A failed replacement endpoint keeps the previous list');
      assert.equal(await read('Array.from(document.querySelectorAll("main button")).some(e => e.textContent === "Cloned" && e.disabled)'), true, 'Refresh failure does not erase known clone badges');
      await read('window.importTest.failReads(false); window.importTest.cloned(false); Array.from(document.querySelectorAll("main button")).find(e => e.textContent === "Retry").click()');
      await wait('document.body.innerText.includes("alice: failed.test repository") && !!' + button + ' && !' + button + '.disabled');
      // The raw-token continuation must stop after a newer Space selection.
      await read('window.importTest.holdToken(); ' + button + '.click()');
      await wait('window.importTest.tokenPending()');
      await read('document.querySelectorAll("nav button")[0].click()');
      await wait('document.querySelector("output").textContent.includes("This Mac")');
      await read('window.importTest.releaseToken()'); await settled();
      assert.equal(await read('window.importTest.imports.length'), 0, 'A retired token fetch cannot start a clone');
      await read('document.querySelectorAll("nav button")[1].click()');
      await wait('!!' + button + ' && !' + button + '.disabled');
      await read('window.importTest.holdImport(); ' + button + '.click()');
      await wait('window.importTest.importPending()');
      await read('window.importTest.navigate("/settings?section=appearance")'); await settled();
      await read('window.importTest.navigate("/workspace/add?step=gitlab")');
      await wait('!!' + button);
      assert.equal(await read(button + '.disabled'), true, 'Remounting cannot submit a duplicate in-flight clone');
      assert.equal(await read('document.querySelector("main").innerText.includes("Cloning a repository into Build")'), true, 'Returning to an in-flight import explains why another clone is disabled');
      await read('window.importTest.navigate("/settings?section=appearance")'); await settled();
      await read('window.importTest.releaseImport()'); await settled();
      assert.equal(await read('window.importTest.href()'), '/settings?section=appearance', 'A completed clone cannot take focus from a newer page');
      await read('window.importTest.holdReads(); window.importTest.setAccount("bob"); window.importTest.navigate("/workspace/add?step=gitlab")');
      await settled();
      assert.equal(await read('document.body.innerText.includes("alice:")'), false, 'Another account never sees retained repository data');
      await read('window.importTest.releaseReads()');
      await wait('document.body.innerText.includes("bob: failed.test repository") && !!' + button + ' && !' + button + '.disabled');
      assert.equal(await read('document.getElementById("gitlab-project-clone-location").value'), '~/Projects');
      await read('window.importTest.holdToken(); ' + button + '.click()');
      await wait('window.importTest.tokenPending()');
      await read('window.importTest.setAccount("charlie"); window.importTest.releaseToken()'); await settled();
      assert.equal(await read('window.importTest.imports.length'), 1, 'A token fetch cannot carry credentials into a new account session');
      await wait('document.body.innerText.includes("charlie: failed.test repository") && !!' + button + ' && !' + button + '.disabled');
      await read('window.importTest.holdImport(); ' + button + '.click()');
      await wait('window.importTest.importPending()');
      await read('window.importTest.holdReads(); window.importTest.releaseImport()');
      await wait('window.importTest.href() === "/workspace/ws_111111111111/chat/new"');
      await read('window.importTest.releaseReads()');
      assert.deepEqual(await read('window.importTest.imports.at(-1)'), {
        owner: { accountId: 'charlie', runtimeUrl: 'http://failed.test', generation: 4 },
        target: { kind: 'ssh', hostId: 'remote' }, configuredGitlabUrl: 'https://gitlab.test',
        cloneUrl: 'https://gitlab.test/team/repo.git', cloneRoot: '~/Projects', projectPath: 'team/repo',
        projectName: 'charlie: failed.test repository', token: 'fake-import-secret',
      });
      assert.equal(await read('JSON.stringify(window.importTest.cache()).includes("fake-import-secret")'), false, 'Raw credentials stay out of query caches');

      // Starter packs use the same real Add Project route, but commit through
      // the native attachment boundary instead of the GitLab clone boundary.
      const starter = 'Array.from(document.querySelectorAll("main [aria-disabled]")).find(e => e.textContent.includes("General"))';
      await read('document.querySelectorAll("nav button")[0].click()');
      await wait('document.querySelector("output").textContent.includes("This Mac")');
      await read('window.importTest.navigate("/workspace/add?step=exploration")');
      await wait('!!' + starter + ' && ' + starter + '.getAttribute("aria-disabled") === "false"');
      await read(starter + '.click()');
      await wait('window.importTest.starterPacks.length === 1');
      assert.deepEqual(await read('window.importTest.starterPacks[0]'), {
        category: 'general', owner: { accountId: 'charlie', runtimeUrl: 'http://local.test', generation: 3 },
      });
      await read('document.querySelectorAll("nav button")[1].click()');
      await wait('document.querySelector("output").textContent.includes("Build")');
      await read('window.importTest.navigate("/settings"); window.importTest.releaseStarter()');
      await settled();
      assert.equal(await read('window.importTest.href()'), '/settings', 'An old starter-pack result cannot move the selected Space');

      await read('document.querySelectorAll("nav button")[0].click()');
      await wait('document.querySelector("output").textContent.includes("This Mac")');
      await read('window.importTest.navigate("/workspace/add?step=exploration")');
      await wait('!!' + starter + ' && ' + starter + '.getAttribute("aria-disabled") === "false"');
      await read(starter + '.click()');
      await wait('window.importTest.starterPacks.length === 2');
      await read('window.importTest.local("http://local-replacement.test"); window.importTest.releaseStarter()');
      await wait('!!' + starter + ' && ' + starter + '.getAttribute("aria-disabled") === "false"');
      assert.equal(await read('window.importTest.href()'), '/workspace/add?step=exploration', 'Connection replacement revokes the old creation without leaving the new page busy');
      await read(starter + '.click()');
      await wait('window.importTest.starterPacks.length === 3');
      await read('window.importTest.setAccount("dana"); window.importTest.releaseStarter()');
      await wait('!!' + starter + ' && ' + starter + '.getAttribute("aria-disabled") === "false"');
      assert.equal(await read('window.importTest.href()'), '/workspace/add?step=exploration', 'Another account cannot inherit an old creation');
      await read(starter + '.click()');
      await wait('window.importTest.starterPacks.length === 4');
      assert.deepEqual(await read('window.importTest.starterPacks[3]'), {
        category: 'general', owner: { accountId: 'dana', runtimeUrl: 'http://local-replacement.test', generation: 4 },
      });
      await read('window.importTest.releaseStarter()');
      await wait('window.importTest.href() === "/workspace/starter-4/chat/new"');

      // Starter-pack presentation survives disconnection, but it cannot grant
      // creation rights to a new daemon until that daemon verifies its list.
      const refresh = ${JSON.stringify('document.querySelector(\'main button[aria-label="Refresh"]\')')};
      const writing = 'Array.from(document.querySelectorAll("main [aria-disabled]")).find(e => e.textContent.includes("Writing"))';
      await read('window.importTest.navigate("/workspace/add?step=exploration")');
      await wait('!!' + starter);
      const templateCallCount = () => read('window.importTest.calls.filter(url => url.includes("/workspace-templates/")).length');
      const beforeDisconnect = await templateCallCount();
      await read('window.importTest.local(null)'); await settled();
      assert.equal(await read('!!' + starter), true, 'Disconnected Spaces keep their starter-pack list visible');
      assert.equal(await read(starter + '.getAttribute("aria-disabled")'), 'true');
      assert.equal(await read(refresh + '.disabled'), true);
      await read(refresh + '.click(); ' + starter + '.click()'); await settled();
      assert.equal(await templateCallCount(), beforeDisconnect, 'Offline refresh cannot call a fallback Runtime');
      assert.equal(await read('window.importTest.starterPacks.length'), 4);
      if (process.env.CAIRNLY_SPACE_TEMPLATES_SCREENSHOT) {
        win.setContentSize(700, 700); await settled();
        assert.equal(await read('document.documentElement.scrollWidth <= innerWidth'), true, 'Saved starter packs fit a narrow window');
        await require('node:fs/promises').writeFile(process.env.CAIRNLY_SPACE_TEMPLATES_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
        win.setContentSize(1000, 750); await settled();
      }
      await read('window.importTest.holdTemplate(); window.importTest.local("http://local-replacement.test")');
      await wait('window.importTest.templatePending() === 1');
      assert.ok(await templateCallCount() > beforeDisconnect, 'Same-address Runtime replacement revalidates the list');
      assert.equal(await read('!!' + starter), true);
      assert.equal(await read(starter + '.getAttribute("aria-disabled")'), 'true');
      await read('window.importTest.releaseTemplate()');
      await wait(starter + '?.getAttribute("aria-disabled") === "false"');

      const beforeWarmReturn = await templateCallCount();
      await read('document.querySelectorAll("nav button")[1].click()');
      await wait('document.querySelector("output").textContent.includes("Build")');
      await read('document.querySelectorAll("nav button")[0].click()');
      await wait('!!' + starter + ' && ' + starter + '.getAttribute("aria-disabled") === "false"');
      assert.equal(await templateCallCount(), beforeWarmReturn, 'Warm return reuses this Space catalogue without another Runtime request');

      // Hold a force-refresh from the old daemon, then let the replacement
      // daemon return a different list before delivering that stale reply.
      await read('window.importTest.holdTemplate(); ' + refresh + '.click(); ' + refresh + '.click()');
      await wait('window.importTest.templatePending() === 1');
      assert.equal(await templateCallCount(), beforeWarmReturn + 1, 'Rapid refresh clicks share one request');
      await read('window.importTest.templateCategory("writing"); window.importTest.local("http://local-replacement.test")');
      await wait('!!' + writing + ' && ' + writing + '.getAttribute("aria-disabled") === "false"');
      await read('window.importTest.releaseTemplate()'); await settled();
      assert.equal(await read('!!' + starter), false, 'An old force-refresh cannot overwrite the new generation');
      assert.equal(await read('!!' + writing), true);

      await read('window.importTest.templateCategory("general"); window.importTest.holdTemplate(); window.importTest.setAccount("erin")');
      await wait('window.importTest.templatePending() === 1');
      assert.equal(await read('!!' + writing), false, 'Account changes never borrow templates from another account');
      await read('window.importTest.releaseTemplate()');
      await wait(starter + '?.getAttribute("aria-disabled") === "false"');
      await read('window.importTest.failTemplates(true); ' + refresh + '.click()');
      await wait('document.querySelector("main [role=status]")?.textContent.includes("couldn’t refresh")');
      assert.equal(await read('!!' + starter), true, 'A refresh failure retains the last-known list');
      assert.equal(await read(starter + '.getAttribute("aria-disabled")'), 'true');
      await read('window.importTest.failTemplates(false); ' + refresh + '.click()');
      await wait(starter + '?.getAttribute("aria-disabled") === "false"');
      assert.deepEqual(errors, []); console.log('SPACE_IMPORT_OK'); app.quit();
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout?.on('data', data => { output += data; }); child.stderr?.on('data', data => { output += data; });
  const [code] = await once(child, 'exit'); assert.equal(code, 0, output); assert.match(output, /SPACE_IMPORT_OK/);
});
