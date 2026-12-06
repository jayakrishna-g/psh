import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app, BrowserWindow, ipcMain, session as electronSession } from 'electron';
import * as pty from 'node-pty';
import { TerminalSshSessionRegistry, SSH_INTERACTION_REQUIRED } from '../../../src/main/ssh/terminal-session';
import { sshSessions, sshAuthenticationViews } from '../../../src/main/ssh/sessions';
import { registerPtyIpc } from '../../../src/main/ipc/pty';
import { IPC } from '../../../src/shared/channels';

const root = process.argv[2];
app.setName('Cairnly SSH Dialog Test');
app.setPath('userData', join(root, 'profile'));
app.disableHardwareAcceleration();

async function run() {
  await app.whenReady();
  const fixture = JSON.parse(await readFile(process.env.SSH_FIXTURE_INFO!, 'utf8'));
  const port = Number(process.env.SSH_FIXTURE_PORT || fixture.port);
  const knownHosts = join(root, 'known_hosts').replaceAll('\\', '/');
  await writeFile(knownHosts, `[127.0.0.1]:${port} ssh-rsa ${fixture.publicKey}\n`);
  const config = join(root, 'ssh_config');
  await writeFile(config, `Host *\n UserKnownHostsFile "${knownHosts}"\n StrictHostKeyChecking yes\n PreferredAuthentications password\n`);
  let processes = 0;
  const registry = new TerminalSshSessionRegistry(() => ({
    executable: process.platform === 'win32' ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe' : '/usr/bin/ssh',
    spawn: (command, args, options) => { processes++; return pty.spawn(command, ['-F', config, ...args], options); },
  }));
  // Only configuration is substituted; the production IPC and view lifecycle run unchanged.
  sshSessions.get = (identity) => registry.get(identity);
  const identity = { host: '127.0.0.1', user: 'fixture', sshPort: port };
  let connection = registry.get(identity);
  const issues: unknown[] = [];
  ipcMain.on(IPC.getInitialRoute, (event) => { event.returnValue = '/'; });
  const win = new BrowserWindow({
    show: false, width: 850, height: 640,
    webPreferences: { preload: join(root, 'preload.cjs'), sandbox: false, contextIsolation: true,
      backgroundThrottling: false, additionalArguments: [`--ssh-fixture-port=${port}`] },
  });
  electronSession.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !['file:', 'data:', 'devtools:'].includes(new URL(details.url).protocol) });
  });
  const errors: string[] = [];
  win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
  registerPtyIpc(() => win, { add: (issue: unknown) => issues.push(issue) } as any, {
    assertExperimentalFeatureEnabled() {}, isSshAvailable: () => true,
  } as any);
  ipcMain.handle('test-host-connect', async () => {
    assert.equal(registry.get(identity), connection);
    return (await connection.execute('printf connected-after-dialog')).stdout.toString();
  });
  const read = (code: string) => win.webContents.executeJavaScript(code, true);
  const waitFor = async (code: string) => {
    const deadline = Date.now() + 10_000;
    while (!(await read(code))) {
      if (Date.now() >= deadline) {
        throw new Error(`Renderer did not reach ${code}; processes=${processes}; connected=${connection.connected}; body=${await read('document.body.innerText')}; ${errors.join('\n')}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  try {
    await assert.rejects(connection.ready(), { message: SSH_INTERACTION_REQUIRED });
    await win.loadFile(join(root, 'index.html'));
    await waitFor('Boolean(window.sshDialogScenario)');
    assert.equal(await read('Boolean(document.querySelector("[role=dialog]"))'), false);
    await read('window.sshDialogScenario.open()');
    await waitFor('Boolean(document.querySelector(".xterm-helper-textarea"))');
    await waitFor('document.querySelector(".xterm-rows").textContent.includes("password:")');
    await read('window.sshDialogScenario.updateHost()');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(processes, 1, 'mounting or refreshing the dialog must not restart the waiting SSH process');
    const layout = await read(`(() => {
      const dialog = document.querySelector('[role=dialog]').getBoundingClientRect();
      const status = [...document.querySelectorAll('span')].find(node => node.textContent === 'Authenticating').getBoundingClientRect();
      return { dialogRight: dialog.right, statusRight: status.right };
    })()`);
    assert.ok(layout.statusRight <= layout.dialogRight, `Authentication status must fit inside the dialog: ${JSON.stringify(layout)}`);
    if (process.env.SSH_DIALOG_SCREENSHOT) {
      await writeFile(process.env.SSH_DIALOG_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
    }
    await read('document.querySelector(".xterm-helper-textarea").focus()');
    await win.webContents.insertText(fixture.password);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
    await waitFor('document.querySelector("#result").textContent === "connected-after-dialog"');
    await waitFor('!document.querySelector("[role=dialog]")');
    assert.equal(connection.connected, true);
    assert.equal(processes, 1);
    assert.equal((await connection.execute('printf still-connected')).stdout.toString(), 'still-connected');
    connection.close();
    connection = registry.get(identity);
    await assert.rejects(connection.ready(), { message: SSH_INTERACTION_REQUIRED });
    await read('window.sshDialogScenario.open()');
    await waitFor('Boolean(document.querySelector(".xterm-helper-textarea"))');
    await read('window.sshDialogScenario.close()');
    await waitFor('!document.querySelector("[role=dialog]")');
    assert.equal(connection.disposed, true, 'cancelling the only authentication view must close the waiting process');

    connection = registry.get(identity);
    await assert.rejects(connection.ready(), { message: SSH_INTERACTION_REQUIRED });
    await read('window.sshDialogScenario.open()');
    await waitFor('Boolean(document.querySelector(".xterm-helper-textarea"))');
    connection.close();
    await waitFor('Boolean(document.querySelector("[role=alert]"))');
    await read('window.sshDialogScenario.close()');
    await waitFor('!document.querySelector("[role=dialog]")');
    connection = registry.get(identity);
    await assert.rejects(connection.ready(), { message: SSH_INTERACTION_REQUIRED });
    const expectedProcesses = processes;
    await read('window.sshDialogScenario.open()');
    await waitFor('document.querySelector(".xterm-rows")?.textContent.includes("password:")');
    assert.equal(processes, expectedProcesses, 'reopening after an error must retain the new waiting process');
    assert.equal(connection.disposed, false);
    await read('document.querySelector(".xterm-helper-textarea").focus()');
    await win.webContents.insertText(fixture.password);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
    await waitFor('document.querySelector("#result").textContent === "connected-after-dialog"');
    await waitFor('!document.querySelector("[role=dialog]")');
    assert.equal(connection.connected, true);
    assert.deepEqual(issues, []);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ ok: true, processes, checks: ['native-password-input', 'dialog-close', 'retained-session', 'host-refresh', 'cancel', 'reopen-after-error'] }));
  } finally {
    sshAuthenticationViews.clear();
    await registry.closeAll();
    win.destroy();
  }
}
run().then(() => app.exit(0), (error) => { console.error(error.stack || error); app.exit(1); });
