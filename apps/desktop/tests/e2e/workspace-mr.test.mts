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
import type { BrowserWindow } from 'electron';

const desktop = new URL('../../', import.meta.url);
const require = createRequire(import.meta.url);

async function checkWorkspaceMr(win: BrowserWindow, nativeRequire: NodeRequire, customTitleBar = false) {
  const assert = nativeRequire('node:assert/strict');
  const errors: string[] = [];
  win.webContents.on('console-message', ({ level, message }) => {
    if (level === 'error') errors.push(message);
  });
  const read = async (code: string) => {
    try {
      return await win.webContents.executeJavaScript(code, true);
    } catch (error) {
      throw new Error(code + '\n' + errors.join('\n'), { cause: error });
    }
  };
  const settle = () =>
    read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const wait = async (code: string) => {
    const end = Date.now() + 8000;
    while (!(await read(code))) {
      assert.ok(
        Date.now() < end,
        code + '\n' + errors.join('\n') + '\n' + (await read('document.body.innerText')),
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const actionButtons = 'Array.from(document.querySelectorAll(' + JSON.stringify(customTitleBar ? '.desktop-titlebar__actions button' : 'main button') + '))';
  const button = actionButtons + '.find(e => e.textContent.trim() === "Create MR")';
  const submit =
    'Array.from(document.querySelectorAll("[role=dialog] button")).find(e => e.textContent.trim() === "Create MR")';
  const edit = async (id: string, text: string) => {
    await read(
      'var field = document.getElementById(' +
        JSON.stringify(id) +
        '); Object.getOwnPropertyDescriptor(field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value").set.call(field, ' +
        JSON.stringify(text) +
        '); field.dispatchEvent(new Event("input", { bubbles: true }))',
    );
    await settle();
  };
  const count = (kind: string) =>
    read(
      'window.workspaceMr.calls.filter(call => call.kind === ' + JSON.stringify(kind) + ').length',
    );
  const prepare = async () => {
    await wait('!!' + button + ' && !' + button + '.disabled');
    await read(button + '.click()');
    await wait('!!' + submit + ' && !' + submit + '.disabled');
  };
  const reset = async () => {
    // Scenario cleanup is an explicit dismissal, not a Runtime replacement.
    if (await read('!!document.querySelector("[role=dialog]")')) {
      await read('Array.from(document.querySelectorAll("[role=dialog] button")).find(e => e.textContent === "Cancel" || e.textContent === "Close").click()');
    }
    await read(
      'window.workspaceMr.fail(""); window.workspaceMr.existing(false); window.workspaceMr.branch("feature"); window.workspaceMr.remote("http://remote.test"); window.workspaceMr.select("space_remote")',
    );
    await wait(
      '!!' + button + ' && !' + button + '.disabled && !document.querySelector("[role=dialog]")',
    );
  };
  if (customTitleBar) {
    await wait('!!' + button + ' && !' + button + '.disabled');
    assert.equal(await read('document.querySelector(".desktop-titlebar__center [data-header-page-scope]")?.textContent'), 'Owned project chat', 'A titlebar slot preserves its page owner, not the root shell context');
    assert.equal(await read('document.querySelector(".desktop-titlebar__actions [data-header-chat-context]")?.dataset.headerChatContext'), 'true', 'Titlebar actions retain the authenticated ChatProvider too');
    await read('window.workspaceMr.settings(true)');
    await wait('document.querySelector(".desktop-titlebar__center")?.textContent === "Settings"');
    assert.equal(await read('!!document.querySelector(".desktop-titlebar__actions")'), false, 'A page without titlebar actions removes the previous controls');
    await read('window.workspaceMr.settings(false)');
    await wait('!!' + button + ' && !' + button + '.disabled');
    assert.equal(await read('document.querySelector(".desktop-titlebar__center")?.textContent'), 'Owned project chat', 'Closing the newer page restores the previous live slot');
  }
  await prepare();
  // A reconnect retires dispatch authority, not this account/project's text.
  await edit('workspace-mr-title', 'Retain this title');
  await edit('workspace-mr-target-project', 'team/target');
  await edit('workspace-mr-target-branch', 'release');
  await edit('workspace-mr-description', 'Unsaved review notes');
  await read('document.getElementById("workspace-mr-draft").click(); window.workspaceMr.remote(null)');
  await settle();
  assert.equal(await read('!!document.querySelector("[role=dialog]")'), true, 'A reconnect keeps the MR draft visible');
  assert.equal(await read(submit + '.disabled'), true, 'Offline drafts cannot admit a push or create');
  await read('window.workspaceMr.hold("lookup"); window.workspaceMr.remote("http://reconnected.test")');
  await wait('window.workspaceMr.pending("lookup") > 0');
  assert.equal(await read(submit + '.disabled'), true, 'The replacement Runtime must reverify the repository before admitting creation');
  await read('window.workspaceMr.release("lookup")');
  await wait('!' + submit + '.disabled');
  assert.deepEqual(await read('Array.from(document.querySelectorAll("[role=dialog] input, [role=dialog] textarea")).map(field => field.value)'),
    ['team/repo:feature', 'team/target', 'release', 'Retain this title', 'Unsaved review notes']);
  assert.equal(await read('document.getElementById("workspace-mr-draft").checked'), true);
  await read('Array.from(document.querySelectorAll("[role=dialog] button")).find(e => e.textContent === "Cancel").click()');
  await reset();
  await prepare();
  await read('window.workspaceMr.hold("status"); ' + submit + '.click(); ' + submit + '.click()');
  await wait('window.workspaceMr.pending("status") > 0');
  assert.equal(
    await read('window.workspaceMr.pending("status")'),
    1,
    'Repeated confirmation must share one pending create across the project',
  );
  await read('window.workspaceMr.select("space_local")');
  await wait('!document.querySelector("[role=dialog]")');
  await read('window.workspaceMr.release("status")');
  await settle();
  assert.equal(await count('push'), 0, 'A Space change during status preflight must stop the push');
  assert.equal(await count('create'), 0);

  // Closing a pending dialog abandons its intent without claiming to undo a request.
  await reset();
  await prepare();
  await read('window.workspaceMr.hold("status"); ' + submit + '.click()');
  await wait('window.workspaceMr.pending("status") === 1');
  await read(
    'Array.from(document.querySelectorAll("[role=dialog] button")).find(e => e.textContent === "Close").click()',
  );
  await wait('!document.querySelector("[role=dialog]")');
  assert.equal(
    await read(button + '.disabled'),
    true,
    'Closing does not release the shared pending lock early',
  );
  await read('window.workspaceMr.release("status")');
  await wait('!' + button + '.disabled');
  assert.equal(await count('push'), 0, 'A dismissed preflight cannot start a push');

  // Defaults arrive asynchronously, but cannot erase something already typed.
  await reset();
  await read('window.workspaceMr.hold("log")');
  await prepare();
  await edit('workspace-mr-title', 'My explicit title');
  await read('window.workspaceMr.release("log")');
  await settle();
  assert.equal(
    await read('document.getElementById("workspace-mr-title").value'),
    'My explicit title',
  );
  await read('window.workspaceMr.hold("push"); ' + submit + '.click()');
  await wait('window.workspaceMr.pending("push") === 1');
  const pushes = await count('push');
  await read('window.workspaceMr.show(false)');
  await wait('!document.querySelector("[role=dialog]") && !' + button);
  await read('window.workspaceMr.show(true)');
  await settle();
  await read('window.workspaceMr.remote("http://remote.test")');
  await wait('!document.querySelector("[role=dialog]") && !!' + button);
  assert.equal(
    await read(button + '.disabled'),
    true,
    'A new connection cannot admit a duplicate while the previous push is pending',
  );
  await read('window.workspaceMr.release("push")');
  await wait('!' + button + '.disabled');
  assert.equal(
    await count('create'),
    0,
    'A same-address Runtime replacement stops create after an old push completes',
  );
  assert.equal(await count('push'), pushes);

  // A failed metadata read has an inline recovery path and keeps explicit drafts.
  await reset();
  await read('window.workspaceMr.fail("project"); ' + button + '.click()');
  const retryProject =
    'Array.from(document.querySelectorAll("[role=dialog] button")).find(e => e.textContent === "Retry project")';
  await wait('!!' + retryProject);
  await edit('workspace-mr-title', 'Keep this title');
  await edit('workspace-mr-target-branch', 'release');
  assert.equal(await read(submit + '.disabled'), true);
  await read('window.workspaceMr.fail(""); ' + retryProject + '.click()');
  await wait('!' + submit + '.disabled');
  assert.equal(
    await read('document.getElementById("workspace-mr-target-branch").value'),
    'release',
    'Metadata recovery cannot replace the user-selected branch with the default',
  );
  assert.equal(
    await read('document.getElementById("workspace-mr-title").value'),
    'Keep this title',
  );
  await read(
    'Array.from(document.querySelectorAll("[role=dialog] button")).find(e => e.textContent === "Cancel").click()',
  );
  await wait('!document.querySelector("[role=dialog]")');

  // Main's account snapshot can retire a rendered control before React commits.
  await prepare();
  const preflightsBeforeAccountChange = await count('status');
  assert.equal(await read('!!window.workspaceMr.captureAction()'), true);
  await read('var capturedAction = window.workspaceMr.captureAction(); window.workspaceMr.hold("status"); var retiredSubmit = ' + submit
    + '; window.workspaceMr.login("replacement-account", false); retiredSubmit.click()');
  await settle();
  assert.equal(await read('capturedAction.isCurrent()'), false,
    'An account change must revoke an existing action lease before React commits');
  assert.equal(await read('window.workspaceMr.captureAction()'), null,
    'An old rendered control cannot capture a lease for the new account');
  assert.equal(await count('status'), preflightsBeforeAccountChange,
    'An old rendered action must not send after the authoritative account changes');
  await read('window.workspaceMr.login("alice"); window.workspaceMr.release("status")');
  await read('Array.from(document.querySelectorAll("[role=dialog] button")).find(e => e.textContent === "Cancel").click()');
  await wait('!document.querySelector("[role=dialog]")');

  // The credential revision changes synchronously, before React can remount.
  await prepare();
  await read('window.workspaceMr.hold("status"); ' + submit + '.click()');
  await wait('window.workspaceMr.pending("status") === 1');
  await read('void window.workspaceMr.rotate(); window.workspaceMr.release("status")');
  await wait('!document.querySelector("[role=dialog]")');
  assert.equal(
    await count('push'),
    pushes,
    'Credential retirement revokes in-flight preflight immediately',
  );

  // A removed project may not inherit the new machine target.
  await prepare();
  await read('window.workspaceMr.hold("status"); ' + submit + '.click()');
  await wait('window.workspaceMr.pending("status") === 1');
  await read('window.workspaceMr.removeProject(); window.workspaceMr.release("status")');
  await settle();
  assert.equal(await count('push'), pushes);
  assert.equal(await read('!!' + button), false);
  await read('window.workspaceMr.restoreProject()');

  // Branch changes before dispatch must never push the wrong branch.
  await reset();
  await prepare();
  await read('window.workspaceMr.branch("another-branch"); ' + submit + '.click()');
  await wait(
    'document.querySelector("[role=dialog] [role=alert]")?.textContent.includes("changed")',
  );
  assert.equal(await count('push'), pushes);

  // Leaving after create was sent cannot undo it, but cannot navigate a new owner.
  await reset();
  await prepare();
  await read('window.workspaceMr.hold("create"); ' + submit + '.click()');
  await wait('window.workspaceMr.pending("create") === 1');
  await read('window.workspaceMr.login("bob")');
  await wait('!document.querySelector("[role=dialog]")');
  const destination = await read('window.workspaceMr.href()');
  await read('window.workspaceMr.release("create")');
  await settle();
  assert.equal(await read('window.workspaceMr.href()'), destination);

  // Offline cache retains navigation, but never authorizes creation.
  await reset();
  await read('window.workspaceMr.remote(null)');
  await wait('!!' + button);
  assert.equal(await read(button + '.disabled'), true);
  const offlineCalls = await read('window.workspaceMr.calls.length');
  await read('window.workspaceMr.invalidate()');
  await settle();
  assert.equal(await read('window.workspaceMr.calls.length'), offlineCalls);
  await read('window.workspaceMr.existing(true); window.workspaceMr.remote("http://remote.test")');
  const go = actionButtons + '.find(e => e.textContent.trim() === "Go to MR")';
  await wait('!!' + go);
  await read('window.workspaceMr.remote(null)');
  await settle();
  assert.equal(
    await read('!!' + go + ' && !' + go + '.disabled'),
    true,
    'Opening a saved MR is navigation, not a remote mutation',
  );
  const requestsBeforeNavigation = await read('window.workspaceMr.calls.length');
  await read(go + '.click()');
  await wait('window.workspaceMr.href().startsWith("/mr-hub")');
  assert.equal(
    await read('window.workspaceMr.calls.length'),
    requestsBeforeNavigation,
    'Cached MR navigation does not require a remote call',
  );
  await read(
    'window.workspaceMr.hold("lookup"); window.workspaceMr.login("charlie"); window.workspaceMr.remote("http://remote.test")',
  );
  await wait('window.workspaceMr.pending("lookup") > 0');
  assert.equal(
    await read('!!' + go),
    false,
    'A new account cannot borrow cached MR navigation from the prior account',
  );
  await read('window.workspaceMr.release("lookup")');
  await wait('!!' + go);

  // Error and retry are visible rather than silently dropping the control.
  await reset();
  await read(
    'window.workspaceMr.fail("lookup"); window.workspaceMr.remote("http://replacement.test")',
  );
  const retry =
    'document.querySelector(' +
    JSON.stringify('button[aria-label="Retry loading merge requests"]') +
    ')';
  await wait('!!' + retry);
  assert.equal(await read('!!' + button + ' && ' + button + '.disabled'), true);
  await read('window.workspaceMr.fail(""); ' + retry + '.click()');
  await wait('!!' + button + ' && !' + button + '.disabled');
  await prepare();
  await edit('workspace-mr-title', 'Create on Build');
  await wait('getComputedStyle(document.querySelector("[role=dialog]")).opacity === "1"');
  win.setContentSize(720, 600);
  await wait('window.innerHeight === 600');
  await settle();
  const dialogLayout = await read(`(() => {
    const dialog = document.querySelector('[role=dialog]');
    const style = getComputedStyle(dialog);
    return { bounds: dialog.getBoundingClientRect().toJSON(), maxHeight: style.maxHeight,
      display: style.display, transform: style.transform, opacity: style.opacity,
      transition: style.transition,
      action: ${submit}.getBoundingClientRect().toJSON(), viewport: innerHeight };
  })()`);
  assert.equal(
    await read(`(() => {
    const dialog = document.querySelector('[role=dialog]').getBoundingClientRect();
    const submit = ${submit}.getBoundingClientRect();
    return dialog.top >= 0 && dialog.bottom <= innerHeight && submit.bottom <= innerHeight;
  })()`),
    true,
    'The MR dialog and primary action remain inside a short Desktop window: ' +
      JSON.stringify(dialogLayout),
  );
  if (process.env.WORKSPACE_MR_SCREENSHOT) {
    await wait('getComputedStyle(document.querySelector("[role=dialog]")).opacity === "1"');
    await nativeRequire('node:fs/promises').writeFile(
      process.env.WORKSPACE_MR_SCREENSHOT,
      (await win.webContents.capturePage()).toPNG(),
    );
  }
  await read('window.workspaceMr.fail("create"); ' + submit + '.click()');
  await wait(
    'document.querySelector("[role=dialog] [role=alert]")?.textContent.includes("create unavailable")',
  );
  assert.equal(
    await read(`(() => {
    const alert = document.querySelector('[role=dialog] [role=alert]').getBoundingClientRect();
    return alert.top >= 0 && alert.bottom <= innerHeight;
  })()`),
    true,
    'Creation failures remain visible without scrolling to the bottom of the form',
  );
  assert.equal(
    await read('document.getElementById("workspace-mr-title").value'),
    'Create on Build',
  );
  await read('window.workspaceMr.fail(""); ' + submit + '.click()');
  await wait('window.workspaceMr.href().startsWith("/mr-hub")');
  assert.equal(
    await read('window.workspaceMr.calls.filter(call => call.kind === "create").at(-1).url'),
    'http://replacement.test/api/mr-hub/mr',
  );
  assert.deepEqual(
    await read('window.workspaceMr.calls.filter(call => call.kind === "create").at(-1).body'),
    {
      source_project_path: 'team/repo',
      source_branch: 'feature',
      target_project_path: 'team/repo',
      target_branch: 'master',
      title: 'Create on Build',
      description: '',
      draft: false,
    },
  );
  assert.equal(
    new URL(await read('window.workspaceMr.calls.filter(call => call.kind === "push").at(-1).url'))
      .pathname,
    '/api/workspaces/remote-project/git/push',
    'The push belongs to the same remote project as the MR',
  );
  assert.equal(
    await read('window.workspaceMr.calls.some(call => call.url.startsWith("ipc:"))'),
    false,
    'Git operations use the captured Runtime API directly, not an independently resolved IPC target',
  );
  assert.deepEqual(await read('window.workspaceMr.unexpected'), []);
  assert.deepEqual(errors, []);
}

for (const customTitleBar of [false, true]) test(
  customTitleBar
    ? 'Windows-style titlebar startup preserves the project Space and chat action ownership'
    : 'chat MR discovery and creation belong to the project Space and credential lifetime',
  { timeout: 120_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'cairnly-workspace-mr-'));
    let child: ReturnType<typeof spawn> | undefined;
    t.after(async () => {
      if (child && child.exitCode === null) child.kill('SIGKILL');
      await rm(root, { recursive: true, force: true });
    });
    await build({
      configFile: false,
      root: fileURLToPath(desktop),
      logLevel: 'warn',
      resolve: {
        alias: {
          '@': fileURLToPath(new URL('src/renderer/src', desktop)),
          '@shared': fileURLToPath(new URL('src/shared', desktop)),
        },
      },
      define: { 'process.env.NODE_ENV': '"test"' },
      plugins: [tailwindcss(), 
        {
          name: 'workspace-mr-host',
          enforce: 'pre',
          resolveId(id) {
            if (id.endsWith('/CommandPalette')) return '\0workspace-mr-palette';
            if (id.endsWith('/host-state-provider')) return '\0workspace-mr-host';
            if (id.endsWith('/desktop-stream-manager')) return '\0workspace-mr-stream';
          },
          load(id) {
            if (id === '\0workspace-mr-palette') return 'export const requestCommandPaletteOpen = () => {};';
            if (id === '\0workspace-mr-stream')
              return 'export const desktopStreamRegistry = { updateHostEndpoint() {} }; export const desktopStreamManager = { respondToElicitation() {} };';
            if (id === '\0workspace-mr-host')
              return 'import { useSyncExternalStore } from "react"; export const useIsFullScreen = () => false; export const useUser = () => ({ id: useSyncExternalStore(window.workspaceMr.subscribeAccount, window.workspaceMr.account) }); export const getHostStateSnapshot = () => ({ user: { id: window.workspaceMr.account() }, runtimeUrl: "http://local.test", runtimeStatus: "ready", runtimeError: null }); export const useRuntimeUrl = () => "http://local.test"; export const useRuntimeStatus = () => "ready"; export const useRuntimeError = () => null; export const useRuntimeUrlForWorkspace = id => window.workspaceMr.runtime(id);';
          },
        },
        react(),
      ],
      build: {
        outDir: root,
        emptyOutDir: false,
        minify: false,
        lib: {
          entry: fileURLToPath(new URL('./fixtures/workspace-mr-renderer.tsx', import.meta.url)),
          formats: ['iife'],
          name: 'WorkspaceMrTest',
          fileName: () => 'renderer.js',
        },
        rollupOptions: { output: { assetFileNames: 'style.[ext]' } },
      },
    });
    await writeFile(
      join(root, 'index.html'),
      '<!doctype html><html class="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>',
    );
    await writeFile(
      join(root, 'main.cjs'),
      [
        'const { app, BrowserWindow, session } = require("electron");',
        'app.setPath("userData", ' +
          JSON.stringify(join(root, 'profile')) +
          '); app.disableHardwareAcceleration();',
        'app.whenReady().then(async () => { session.defaultSession.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !["file:", "data:"].includes(new URL(details.url).protocol) }));',
        'const win = new BrowserWindow({ show: false, width: 1000, height: 850, webPreferences: { backgroundThrottling: false } });',
        'const __name = (value, name) => Object.defineProperty(value, "name", { value: name, configurable: true });',
        'const checks = (' +
          checkWorkspaceMr.toString() +
          ')(win, require, ' + JSON.stringify(customTitleBar) + '); checks.catch(() => {});',
        'await win.loadFile(' +
          JSON.stringify(join(root, 'index.html')) +
          ', { hash: ' + JSON.stringify(customTitleBar ? 'custom-titlebar' : '') + ' }); await checks; console.log("WORKSPACE_MR_OK"); app.quit();',
        '}).catch(error => { console.error(error); app.exit(1); });',
      ].join('\n'),
    );
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    child = spawn(require('electron'), [join(root, 'main.cjs')], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout?.on('data', (data) => {
      output += data;
    });
    child.stderr?.on('data', (data) => {
      output += data;
    });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, output);
    assert.match(output, /WORKSPACE_MR_OK/);
  },
);
