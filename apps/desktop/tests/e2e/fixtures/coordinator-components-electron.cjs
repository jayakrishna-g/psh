const assert = require('node:assert/strict');
const { join } = require('node:path');
const { app, BrowserWindow, session } = require('electron');
const [root, scenario] = process.argv.slice(2);
app.setPath('userData', join(root, `profile-${scenario}`));
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !['file:', 'data:'].includes(new URL(details.url).protocol) }));
  const win = new BrowserWindow({ show: false, width: 800, height: 700, webPreferences: { backgroundThrottling: false, sandbox: true } });
  const errors = [];
  win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
  const run = code => win.webContents.executeJavaScript(code, true);
  const until = async code => {
    const deadline = Date.now() + 5000;
    while (!await run(code)) {
      assert.ok(Date.now() < deadline, `Timed out: ${code}\n${errors.join('\n')}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  await win.loadFile(join(root, 'index.html'));
  await until('!!window.coordinatorComponents');
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });

  if (scenario === 'assignments') {
    const trigger = 'document.querySelector("[data-coordinator-assignments-toggle]")';
    assert.equal(await run(`${trigger}.getAttribute('aria-expanded')`), 'false', 'Assignments stay collapsed until asked for, on the latest reply too');
    assert.equal(await run('document.querySelector("[data-coordinator-assignment]")'), null);
    await run(`${trigger}.focus()`);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
    await until(`${trigger}.getAttribute('aria-expanded') === 'true'`);
    await until('document.querySelector("[data-coordinator-assignment=tests]") !== null');
    assert.equal(await run('document.querySelectorAll("[data-coordinator-assignments] button").length'), 1, 'The compact list has one focusable trigger, with no nested button');
    assert.equal(await run(`${trigger}.type`), 'button');
    assert.ok(await run(`document.getElementById(${trigger}.getAttribute('aria-controls'))?.textContent.includes('Regression tests')`));
    assert.ok(await run('document.querySelector("[data-coordinator-assignment=tests]").textContent.includes("Worker resumes when the task exits")'));
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
    await until(`${trigger}.getAttribute('aria-expanded') === 'false'`);
    await until('document.querySelector("[data-coordinator-assignment]") === null');
    await run('window.coordinatorComponents.refreshChatIds(); new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    assert.equal(await run(`${trigger}.getAttribute('aria-expanded')`), 'false', 'Ordinary updates preserve the manual expansion choice');
    assert.equal(await run(`document.activeElement === ${trigger}`), true, 'The toggle retains keyboard focus');
    // Native Enter activation needs the character event as well as raw keys.
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
    await until(`${trigger}.getAttribute('aria-expanded') === 'true'`);
    await run('window.coordinatorComponents.setLatest(false); new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    assert.equal(await run(`${trigger}.getAttribute('aria-expanded')`), 'true', 'A newer reply leaves the expansion choice alone');
    await until('document.querySelector("[data-coordinator-assignment=tests]") !== null');
    await run(`${trigger}.click()`);
    await until(`${trigger}.getAttribute('aria-expanded') === 'false'`);
  } else if (scenario === 'intro') {
    await run('window.coordinatorComponents.setIntroOpen(true)');
    await until('document.querySelector("[role=dialog]") !== null');
    assert.ok(await run('document.getElementById(document.querySelector("[role=dialog]").getAttribute("aria-labelledby"))?.textContent.includes("Meet Space Assistant")'));
    await run('document.querySelector("[data-coordinator-intro-dismiss]").click()');
    await until('document.querySelector("[role=dialog]") === null');
    await run('window.coordinatorComponents.setIntroOpen(true)');
    await until('document.querySelector("[role=dialog]") !== null');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await until('document.querySelector("[role=dialog]") === null');
  } else {
    throw new Error(`Unknown scenario: ${scenario}`);
  }
  assert.deepEqual(errors, []);
  console.log('COORDINATOR_COMPONENTS_OK');
  app.quit();
}).catch(error => { console.error(error.stack); app.exit(1); });
