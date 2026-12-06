const assert = require('node:assert/strict');
const { join } = require('node:path');
const { readFileSync, writeFileSync } = require('node:fs');
const Module = require('node:module');
const { app, BrowserWindow, ipcMain, session } = require('electron');
const root = process.argv[2];
const config = JSON.parse(readFileSync(join(root, 'config.json')));
app.setPath('userData', join(root, 'profile'));
app.setAppLogsPath(join(root, 'electron-logs'));
app.disableHardwareAcceleration();
require('tsx/cjs');
const { createLocalRuntimeCliAdapter } = require('../../../../packages/runtime-bindings/src/node-runtime/runtime-cli.ts');
const { runtimeSetupEventFromBootstrap } = require('../../../../packages/runtime-bindings/src/node-runtime/ensure-runtime.ts');
let listener;
const adapter = createLocalRuntimeCliAdapter({
  runtimeBinary: config.launcher, runtimeBinaryEnv: config.env,
  onBootstrapEvent: event => listener?.(runtimeSetupEventFromBootstrap(event)),
});
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (/\/workspace-manager(?:\.js)?$/.test(request)) return { WorkspaceManager: class {
    getRuntimeCli() { return adapter; }
    listLocalWorkspaces() { return []; }
    getAuthenticatedUserId() { return null; }
    setAuthenticatedUserId() {}
    async warmRuntimeAssets() { await adapter.warmRuntime(); }
    async ensureRuntime(_preferences, onEvent) {
      listener = onEvent;
      return { runtimeUrl: await adapter.ensureReady(), user: null };
    }
  } };
  return originalLoad.call(this, request, parent, isMain);
};
const { Orchestrator } = require('../../src/main/workspaces/orchestrator.ts');
Module._load = originalLoad;
const values = { workspaces: [], experimentalFeatures: { ssh_workspaces: false } };
const orchestrator = new Orchestrator({ get: key => values[key], set: (key, value) => { values[key] = value; } },
  { add: () => ({ id: 'test-issue' }), dismissMatching: () => 0 });
orchestrator.refreshRuntimeMetadata = async () => null;
let win;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function wait(check, message, timeout = 45_000) {
  const deadline = Date.now() + timeout;
  while (!(await check())) { assert.ok(Date.now() < deadline, message); await sleep(50); }
}
async function main() {
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    callback({ cancel: !['file:', 'data:', 'devtools:'].includes(url.protocol) && url.hostname !== '127.0.0.1' });
  });
  let retryCalls = 0;
  const { IPC } = require('../../src/shared/channels.ts');
  ipcMain.handle(IPC.ensureAppRuntime, () => { retryCalls++; return orchestrator.retryRuntimeStartupFromUser(); });
  ipcMain.on('get-initial-route', event => { event.returnValue = '/'; });
  ipcMain.on('ui-message', (_event, message) => { if (message.type === 'ready') void orchestrator.handleMessage(message); });
  win = new BrowserWindow({ width: 1000, height: 760, show: false, webPreferences: {
    preload: join(root, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false,
  } });
  orchestrator.win = win;
  await win.loadFile(join(root, 'index.html'));
  const read = source => win.webContents.executeJavaScript(source);
  let failure;
  const startup = orchestrator.ensureAppRuntime().catch(error => { failure = error; });
  await wait(async () => (await read('document.body.innerText')).includes('taking longer than expected'),
    'slow startup did not remain visible and recoverable');
  assert.ok((await read('document.body.innerText')).includes('Checking and updating your local data'),
    'login must describe the runtime activity alongside the delay');
  await read('renderer.showOnboarding()');
  await wait(async () => (await read("document.getElementById('onboarding-startup')?.innerText ?? ''")).includes('Checking and updating your local data'),
    'onboarding must describe the runtime activity');
  assert.ok((await read('document.body.innerText')).includes('taking longer than expected'));
  if (process.env.CAIRNLY_STARTUP_EVIDENCE_DIR) writeFileSync(join(process.env.CAIRNLY_STARTUP_EVIDENCE_DIR, config.scenario + '-onboarding.png'),
    (await win.webContents.capturePage()).toPNG());
  await read('renderer.showLogin()');
  await wait(async () => await read("!document.getElementById('onboarding-startup') && document.body.innerText.includes('Checking and updating your local data')"),
    'login must retain the activity after remount');
  assert.equal(await read('renderer.snapshot().runtimeStatus'), 'starting');
  assert.equal(await read('renderer.snapshot().runtimeError'), null);
  const pending = await adapter.status();
  const pid = pending.pid;
  assert.ok(pid);
  if (process.env.CAIRNLY_STARTUP_EVIDENCE_DIR) writeFileSync(join(process.env.CAIRNLY_STARTUP_EVIDENCE_DIR, config.scenario + '-waiting.png'),
    (await win.webContents.capturePage()).toPNG());
  if (config.scenario === 'stop-pending') {
    orchestrator.cancelRuntimeStartup();
    await adapter.stop();
    await startup;
    assert.equal((await adapter.status()).running, false);
    assert.equal(await read('renderer.snapshot().runtimeUrl'), null);
  } else {
    writeFileSync(join(root, 'init-gate'), 'go');
    await startup;
    if (config.scenario === 'initialization-error') {
      assert.equal(failure?.code, 'migration_failed');
      await wait(async () => (await read('document.body.innerText')).includes('Try again'), 'failure needs a retry action');
      assert.equal(await read('renderer.snapshot().runtimeStatus'), 'error');
      writeFileSync(join(root, 'init-gate.repaired'), 'fixed');
      await adapter.stop();
      await read(`Array.from(document.querySelectorAll('button')).find(button => button.textContent.includes('Try again')).click()`);
      await wait(() => retryCalls === 1, 'Try again was enabled but its click did not reach the Runtime', 5_000);
      await wait(async () => (await read('renderer.snapshot().runtimeStatus')) === 'ready', 'retry never recovered after the failure was fixed');
    } else {
      assert.equal(failure, undefined);
      assert.equal((await adapter.status()).pid, pid, 'late readiness must adopt the same daemon');
      await wait(async () => (await read('renderer.snapshot().runtimeStatus')) === 'ready', 'renderer never connected');
      assert.equal((await read('document.body.innerText')).includes('taking longer than expected'), false);
      const status = await adapter.status();
      await read(`renderer.configureRuntimeClientIdentity(${JSON.stringify({ name: 'desktop', version: status.version, variant: status.variant })})`);
      const url = await read('renderer.snapshot().runtimeUrl');
      assert.ok(Array.isArray(await read(`renderer.workspaces(${JSON.stringify(url)})`)), 'renderer auth must be installed with the late endpoint');
    }
  }
  orchestrator.runtimeSupervisor.stop();
  orchestrator.clearMetadataRetry();
  await adapter.stop();
  assert.equal((await adapter.status()).running, false);
  adapter.closeStatusMonitor();
  console.log('Startup lifecycle verified: ' + config.scenario);
  win.destroy();
  app.exit(0);
}
main().catch(async error => {
  console.error(error.stack);
  orchestrator.cancelRuntimeStartup();
  orchestrator.runtimeSupervisor.stop();
  await adapter.stop().catch(() => {});
  app.exit(1);
});
