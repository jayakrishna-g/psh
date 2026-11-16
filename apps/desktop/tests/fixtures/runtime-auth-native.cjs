// Real Electron main -> production preload -> production host state + client.
const assert = require('node:assert/strict');
const { join } = require('node:path');
const Module = require('node:module');
const { app, BrowserWindow, ipcMain, session } = require('electron');
const root = process.argv[2];
app.setPath('userData', join(root, 'profile'));
app.setAppLogsPath(join(root, 'logs'));
app.disableHardwareAcceleration();

async function main() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const endpoint = JSON.parse(input);
  // Only the launcher's returned endpoint is substituted. The Orchestrator's
  // IPC sender, preload, renderer auth map, HTTP and Socket.IO clients are real.
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (/\/workspace-manager(?:\.js)?$/.test(request)) {
      return { WorkspaceManager: class {
        getRuntimeCli() { return { authToken: () => endpoint.transportToken }; }
        listLocalWorkspaces() { return []; }
      } };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  require('tsx/cjs');
  const { Orchestrator } = require('../../src/main/workspaces/orchestrator.ts');
  Module._load = originalLoad;
  const values = { workspaces: [], experimentalFeatures: { ssh_workspaces: false } };
  const store = { get: key => values[key], set: (key, value) => { values[key] = value; } };
  const orchestrator = new Orchestrator(store, { add: () => ({ id: 'test' }) });
  orchestrator.localRuntimeUrl = endpoint.runtimeUrl;
  orchestrator.refreshRuntimeMetadata = async () => ({ id: 'runtime-smoke-user' });
  await orchestrator.patchState({ runtimeUrl: endpoint.runtimeUrl, runtimeStatus: 'ready', user: { id: 'runtime-smoke-user' } });
  const messages = [];
  ipcMain.on('get-initial-route', event => { event.returnValue = '/'; });
  ipcMain.on('ui-message', (_event, message) => {
    messages.push(message.type);
    if (message.type === 'ready') void orchestrator.handleMessage(message);
  });
  await app.whenReady();
  const allowedHost = new URL(endpoint.runtimeUrl).host;
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    callback({ cancel: !['file:', 'data:', 'devtools:'].includes(url.protocol) && url.host !== allowedHost });
  });
  const win = new BrowserWindow({ show: false, webPreferences: {
    preload: join(root, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false,
  } });
  orchestrator.win = win;
  await win.loadFile(join(root, 'index.html'));
  const read = source => win.webContents.executeJavaScript(source);
  const deadline = Date.now() + 5_000;
  while (!(await read('Boolean(renderer.receivedState?.runtimeUrl)'))) {
    assert.ok(Date.now() < deadline, 'renderer did not receive its initial IPC state');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const url = JSON.stringify(endpoint.runtimeUrl);
  await read(`renderer.configureRuntimeClientIdentity(${JSON.stringify({ name: 'desktop', version: endpoint.version, variant: endpoint.variant })})`);
  assert.ok(Array.isArray(await read(`renderer.fetchWorkspaces(${url})`)), 'renderer HTTP must authenticate');
  const target = JSON.stringify({ runtimeUrl: endpoint.runtimeUrl, workspaceId: endpoint.workspaceId, chatId: endpoint.chatId });
  await read(`renderer.desktopStreamRegistry.setLocalRuntimeUrl(${url}); renderer.desktopStreamRegistry.openChat(${target})`);
  assert.equal(messages.includes('logout'), false, 'socket authentication must not log the user out');
  assert.equal(messages.includes('verifyAuth'), false, 'fresh renderer socket must authenticate without recovery');
  await read('renderer.desktopStreamRegistry.disconnectAll()');
  console.log('Native renderer HTTP and Socket.IO authenticated');
  win.destroy();
  app.exit(0);
}

main().catch(error => {
  // Do not dump endpoint/token-bearing objects into test output.
  console.error(error.message);
  app.exit(1);
});
