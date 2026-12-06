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

async function checkGitlabSettings(win: BrowserWindow, nativeRequire: NodeRequire) {
  const assert = nativeRequire('node:assert/strict');
  const errors: string[] = [];
  win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
  const read = (code: string) => win.webContents.executeJavaScript(code, true);
  const settle = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const wait = async (code: string) => {
    const end = Date.now() + 10000;
    while (!await read(code)) {
      assert.ok(Date.now() < end, code + '\n' + errors.join('\n') + '\n' + await read('document.body.textContent.slice(-1800)'));
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const url = 'document.querySelector("#settings-gitlab-instance-url")';
  const token = 'document.querySelector("#settings-gitlab-api-key")';
  const save = 'Array.from(document.querySelectorAll("button")).find(e => ["Update API key", "Connect GitLab", "Save instance", "Validating..."].includes(e.textContent.trim()))';
  const remoteUrl = 'https://remote.test-alice.example.test';
  const localUrl = 'https://local.test-alice.example.test';
  const edit = async (id: string, value: string) => {
    await read('var input = document.getElementById(' + JSON.stringify(id) + '); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ' + JSON.stringify(value) + '); input.dispatchEvent(new Event("input", { bubbles: true }))');
    await settle();
  };
  const ready = async (value: string) => {
    await wait(url + '?.value === ' + JSON.stringify(value) + ' && !' + token + '.disabled');
  };
  await ready(remoteUrl);
  const disconnect = 'document.querySelector("button[aria-label=\'Disconnect GitLab\']")';
  assert.equal(await read('!!' + disconnect), true, 'The single integration settings page must retain disconnect capability');
  await read(disconnect + '.click()');
  await wait('document.querySelector("[role=dialog]")?.textContent.includes("Build")');
  if (process.env.CAIRNLY_GITLAB_SETTINGS_SCREENSHOT) {
    await settle();
    await wait('!!document.querySelector("[role=dialog]") && getComputedStyle(document.querySelector("[role=dialog]")).opacity === "1"');
    await nativeRequire('node:fs/promises').writeFile(process.env.CAIRNLY_GITLAB_SETTINGS_SCREENSHOT + '-disconnect.png', (await win.webContents.capturePage()).toPNG());
  }
  await read('window.chatRecovery.selectSpace("space_local")');
  await ready(localUrl);
  assert.equal(await read('document.querySelector("[role=dialog]")'), null, 'Changing machines dismisses credential-removal confirmation');
  assert.equal(await read('window.chatRecovery.integrationDeletes.length'), 0);
  await read('window.chatRecovery.selectSpace("space_remote")');
  await ready(remoteUrl);
  await edit('settings-gitlab-api-key', 'fixture-remote-secret');
  await read('window.chatRecovery.selectSpace("space_local")');
  await ready(localUrl);
  assert.equal(await read(token + '.value'), '', 'A token drafted for Build must never appear in This Mac’s form');
  await read('window.chatRecovery.selectSpace("space_remote")');
  await ready(remoteUrl);
  assert.equal(await read(token + '.value'), '', 'Secrets are discarded, not retained in a Space cache');

  // Cached non-secret details stay readable, without granting save permission.
  await edit('settings-gitlab-api-key', 'fixture-disconnected-secret');
  await read('window.chatRecovery.disconnect()');
  await wait(url + '?.value === ' + JSON.stringify(remoteUrl));
  assert.equal(await read(url + '.readOnly'), true);
  assert.equal(await read(token + '.value'), '');
  assert.equal(await read(token + '.disabled && ' + save + '.disabled'), true);
  assert.equal(await read(disconnect + '.disabled'), true, 'Saved connection metadata cannot authorize credential removal');
  assert.equal(await read('document.body.textContent.includes("Last checked: Connected")'), true, 'A saved GitLab status is not presented as a live connection');
  if (process.env.CAIRNLY_GITLAB_SETTINGS_SCREENSHOT) {
    win.setContentSize(760, 740);
    await settle();
    await nativeRequire('node:fs/promises').writeFile(process.env.CAIRNLY_GITLAB_SETTINGS_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
    win.setContentSize(1200, 900);
    await settle();
  }
  const beforeOffline = await read('window.chatRecovery.requests.length');
  await read('window.chatRecovery.invalidateGitlab()');
  await settle();
  assert.equal(await read('window.chatRecovery.requests.length'), beforeOffline);
  await read('window.chatRecovery.holdGitlabRead(); window.chatRecovery.replaceEndpoint("http://replacement.test")');
  await wait('window.chatRecovery.gitlabReadsPending() > 0');
  assert.equal(await read(url + '.value'), remoteUrl, 'Replacement connections may borrow only this Space’s last-known details');
  assert.equal(await read(save + '.disabled && ' + token + '.disabled'), true);
  await read('window.chatRecovery.releaseGitlabReads()');
  await ready('https://replacement.test-alice.example.test');

  // A background read cannot overwrite a user edit or a newer acknowledged save.
  await edit('settings-gitlab-instance-url', 'https://chosen.example.test');
  await read('window.chatRecovery.holdGitlabRead(); void window.chatRecovery.invalidateGitlab(); ' + save + '.click()');
  await wait('window.chatRecovery.gitlabReadsPending() > 0');
  assert.equal(await read('window.chatRecovery.gitlabWrites.length'), 0, 'A refresh must revoke save capability before React renders its disabled button');
  await read('window.chatRecovery.releaseGitlabReads()');
  await wait('!' + token + '.disabled');
  assert.equal(await read(url + '.value'), 'https://chosen.example.test');
  await edit('settings-gitlab-api-key', 'fixture-submitted-secret');
  await read('window.chatRecovery.seedCredentialViews("gitlab")');
  await read('window.chatRecovery.holdGitlabWrite(); ' + save + '.click(); ' + save + '.click()');
  await wait('window.chatRecovery.gitlabWritesPending() > 0');
  assert.equal(await read('window.chatRecovery.gitlabWrites.length'), 1);
  assert.deepEqual(await read('window.chatRecovery.gitlabWrites[0]'), {
    url: 'http://replacement.test/api/mr-hub/gitlab/token', account: 'alice',
    body: { token: 'fixture-submitted-secret', gitlab_url: 'https://chosen.example.test' },
  });
  assert.equal(await read('JSON.stringify(window.chatRecovery.cachedData()).includes("fixture-submitted-secret")'), false, 'Neither query data nor mutation variables may cache the token');
  const notices = await read('window.chatRecovery.toasts().length');
  await read('window.chatRecovery.selectSpace("space_local")');
  await ready(localUrl);
  await edit('settings-gitlab-api-key', 'fixture-local-draft');
  await read('window.chatRecovery.releaseGitlabWrites()');
  await settle();
  assert.equal(await read(token + '.value'), 'fixture-local-draft', 'Remote completion must not clear another machine’s draft');
  assert.equal(await read(url + '.value'), localUrl);
  assert.equal(await read('window.chatRecovery.toasts().length'), notices, 'Remote completion must not announce success over another Space');
  assert.deepEqual(await read('window.chatRecovery.credentialViews("gitlab")'), ['machine-repositories', 'other-account', 'other-service', 'other-space'], 'Even a late token change clears every generation of its own review/import cache, without clearing another owner or machine data');

  await read('window.chatRecovery.selectSpace("space_remote")');
  await ready('https://chosen.example.test');
  assert.equal(await read(token + '.value'), '');
  await edit('settings-gitlab-api-key', 'fixture-old-account-secret');
  await read('window.chatRecovery.login("bob")');
  await ready('https://replacement.test-bob.example.test');
  assert.equal(await read(token + '.value'), '', 'A new account cannot inherit a token draft or connection details');
  await edit('settings-gitlab-api-key', 'fixture-old-generation-secret');
  await read('window.chatRecovery.replaceEndpoint("http://replacement.test")');
  await ready('https://replacement.test-bob.example.test');
  assert.equal(await read(token + '.value'), '', 'Same-URL Runtime replacement also clears credential drafts');

  // Explicit failure keeps this form editable for retry; success clears its secret.
  await edit('settings-gitlab-instance-url', 'https://bob-chosen.example.test');
  await edit('settings-gitlab-api-key', 'fixture-bob-secret');
  await read('window.chatRecovery.failGitlabWrite(true); ' + save + '.click()');
  await wait('document.body.textContent.includes("Could not save GitLab instance") && !' + save + '.disabled');
  assert.equal(await read(token + '.value'), 'fixture-bob-secret');
  await read('window.chatRecovery.failGitlabWrite(false); window.chatRecovery.holdGitlabWrite(); ' + save + '.click()');
  await wait('window.chatRecovery.gitlabWritesPending() > 0');
  await read('window.chatRecovery.holdGitlabRead(); void window.chatRecovery.invalidateGitlab()');
  await wait('window.chatRecovery.gitlabReadsPending() > 0');
  await read('window.chatRecovery.releaseGitlabWrites()');
  await wait(token + '.value === "" && ' + save + '.disabled');
  await read('window.chatRecovery.releaseGitlabReads()');
  await settle();
  assert.equal(await read(url + '.value'), 'https://bob-chosen.example.test');
  assert.equal(await read('JSON.stringify(window.chatRecovery.cachedData()).includes("fixture-bob-secret")'), false);
  // URL-only saves must preserve the existing credential rather than POST an empty token.
  await edit('settings-gitlab-instance-url', 'https://bob-updated.example.test');
  await read('window.chatRecovery.seedCredentialViews("gitlab")');
  await read(save + '.click()');
  await wait(save + '.disabled && !' + token + '.disabled');
  assert.deepEqual(await read('window.chatRecovery.gitlabWrites.at(-1)'), {
    url: 'http://replacement.test/api/mr-hub/gitlab/config', account: 'bob',
    body: { gitlab_url: 'https://bob-updated.example.test' },
  });
  assert.equal(await read('window.chatRecovery.credentialViews("gitlab").includes("old-credential")'), false, 'Changing GitLab instance also retires the previous server data');

  // A failed read is recoverable in place, without leaving Settings or
  // reconnecting a healthy machine. Previously verified details stay visible.
  const retry = 'Array.from(document.querySelectorAll("button")).find(e => e.getAttribute("aria-label") === "Retry loading GitLab settings")';
  await read('window.chatRecovery.failGitlabRead(true); void window.chatRecovery.invalidateGitlab()');
  await wait('document.body.textContent.includes("Could not refresh GitLab details for Build")');
  assert.equal(await read(url + '.value'), 'https://bob-updated.example.test');
  assert.equal(await read(token + '.disabled && ' + save + '.disabled'), true);
  assert.equal(await read('!!' + retry), true, 'A failed GitLab refresh must offer an in-place retry');
  if (process.env.CAIRNLY_GITLAB_SETTINGS_SCREENSHOT) {
    win.setContentSize(760, 740);
    await settle();
    await nativeRequire('node:fs/promises').writeFile(process.env.CAIRNLY_GITLAB_SETTINGS_SCREENSHOT + '-retry.png', (await win.webContents.capturePage()).toPNG());
    win.setContentSize(1200, 900);
    await settle();
  }
  await read('window.chatRecovery.failGitlabRead(false); window.chatRecovery.holdGitlabRead(); ' + retry + '.click(); ' + retry + '?.click()');
  await wait('window.chatRecovery.gitlabReadsPending() > 0');
  assert.equal(await read('window.chatRecovery.gitlabReadsPending()'), 1, 'Rapid retry clicks coalesce into one status read');
  await read('window.chatRecovery.releaseGitlabReads()');
  await ready('https://bob-updated.example.test');

  // A new account has no cache to borrow but must still be able to recover.
  await read('window.chatRecovery.failGitlabRead(true); window.chatRecovery.login("charlie")');
  await wait('document.body.textContent.includes("GitLab settings unavailable")');
  assert.equal(await read('!!' + url), false, 'Cold failure cannot show the previous account’s instance');
  assert.equal(await read('!!' + retry), true, 'First-load failure also offers retry');
  await read('window.chatRecovery.disconnect()');
  await settle();
  assert.equal(await read('!!' + retry + ' && !' + retry + '.disabled'), false, 'Offline recovery belongs to the Space connection notice');
  await read('window.chatRecovery.replaceEndpoint("http://retry.test")');
  await wait('!!' + retry);
  await read('window.chatRecovery.failGitlabRead(false); ' + retry + '.click()');
  await ready('https://retry.test-charlie.example.test');
  const confirm = 'Array.from(document.querySelectorAll("[role=dialog] button")).find(e => e.textContent.trim() === "Disconnect")';
  await read(disconnect + '.click()');
  await wait('!!' + confirm);
  await read('window.chatRecovery.replaceEndpoint("http://retry.test"); ' + confirm + '?.click()');
  await ready('https://retry.test-charlie.example.test');
  assert.equal(await read('window.chatRecovery.integrationDeletes.length'), 0, 'A same-address Runtime replacement revokes an already open confirmation synchronously');
  await read(disconnect + '.click()');
  await wait('!!' + confirm);
  await read('window.chatRecovery.holdIntegrationDelete(); ' + confirm + '.click(); ' + confirm + '?.click()');
  await wait('window.chatRecovery.integrationDeletesPending() === 1');
  assert.equal(await read(disconnect + '.disabled && ' + token + '.disabled'), true, 'Removal shares the save lock');
  await read('window.chatRecovery.seedCredentialViews("gitlab")');
  await read('window.chatRecovery.releaseIntegrationDeletes(true)');
  await wait('document.body.textContent.includes("Disconnect unavailable") && !' + disconnect + '.disabled');
  assert.equal(await read('window.chatRecovery.credentialViews("gitlab").includes("old-credential")'), true, 'Failed removal does not discard the unchanged identity cache');
  await read(disconnect + '.click()');
  await wait('!!' + confirm);
  await read('window.chatRecovery.holdIntegrationDelete(); ' + confirm + '.click()');
  await wait('window.chatRecovery.integrationDeletesPending() === 1');
  await read('window.chatRecovery.selectSpace("space_local")');
  await ready('https://local.test-charlie.example.test');
  await read('window.chatRecovery.selectSpace("space_remote")');
  await wait(url + '?.value === "https://retry.test-charlie.example.test"');
  assert.equal(await read(disconnect + '.disabled && ' + token + '.disabled'), true, 'Returning to a Space cannot start a save or second removal while its previous removal is pending');
  await read('window.chatRecovery.selectSpace("space_local")');
  await ready('https://local.test-charlie.example.test');
  await edit('settings-gitlab-api-key', 'fixture-local-after-delete');
  const beforeDeleteNotices = await read('window.chatRecovery.toasts().length');
  await read('window.chatRecovery.releaseIntegrationDeletes()');
  await settle();
  assert.equal(await read('window.chatRecovery.credentialViews("gitlab").includes("old-credential")'), false, 'Successful removal clears credential-owned presentation even after leaving the Space');
  assert.equal(await read(token + '.value'), 'fixture-local-after-delete');
  assert.equal(await read('window.chatRecovery.toasts().length'), beforeDeleteNotices, 'Late removal cannot report success over another Space');
  assert.deepEqual(await read('window.chatRecovery.integrationDeletes'), [
    { url: 'http://retry.test/api/mr-hub/gitlab/token', account: 'charlie' },
    { url: 'http://retry.test/api/mr-hub/gitlab/token', account: 'charlie' },
  ]);
  await read('window.chatRecovery.selectSpace("space_remote")');
  await ready('https://retry.test-charlie.example.test');
  assert.equal(await read('!!' + disconnect), false, 'Verified removal offers connection setup, not another disconnect');
  await edit('settings-gitlab-api-key', 'fixture-reconnect');
  await read(save + '.click()');
  await wait('!!' + disconnect + ' && !' + disconnect + '.disabled');
  assert.deepEqual(await read('window.chatRecovery.unexpectedRequests'), []);
  assert.deepEqual(errors, []);
}

test('GitLab settings retain safe Space data without carrying token drafts or late saves between machines', { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-space-gitlab-settings-'));
  let child: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  });
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' }, worker: { format: 'es' },
    plugins: [tailwindcss(), { name: 'space-gitlab-settings-transport', enforce: 'pre', resolveId(id, importer) {
      if (/\/desktop-stream-manager(?:\.ts)?$/.test(id) && !importer?.endsWith('/chat-recovery-transport.ts')) return fileURLToPath(new URL('./fixtures/chat-recovery-transport.ts', import.meta.url));
    } }, react()],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/chat-recovery-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'GitlabSettingsTest', fileName: () => 'renderer.js' },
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
    'const checks = (' + checkGitlabSettings.toString() + ')(win, require); checks.catch(() => {});',
    'await win.loadFile(' + JSON.stringify(html) + ', { hash: "gitlab-settings" });',
    'await checks; console.log("SPACE_GITLAB_SETTINGS_OK"); app.quit();',
    '}).catch(error => { console.error(error); app.exit(1); });',
  ].join('\n');
  new Script(script);
  await writeFile(join(root, 'main.cjs'), script);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(require('electron'), [join(root, 'main.cjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout?.on('data', value => { output += value; }); child.stderr?.on('data', value => { output += value; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, output); assert.match(output, /SPACE_GITLAB_SETTINGS_OK/);
});
