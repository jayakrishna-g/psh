const assert = require('node:assert/strict');
const { join } = require('node:path');
const { createServer } = require('node:http');
const { Server } = require('socket.io');
const { app, BrowserWindow, session } = require('electron');
const [root, scenario] = process.argv.slice(2);
app.setName('Cairnly Coordinator lifecycle test');
app.setPath('userData', join(root, `profile-${scenario}`));
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const server = createServer();
  const io = new Server(server);
  const socketErrors = [];
  const leftChats = [];
  let resolveWorkerLeft;
  const workerLeft = new Promise(resolve => { resolveWorkerLeft = resolve; });
  io.on('connection', socket => {
    socket.onAny((event, payload) => {
      if (!['join_chat', 'leave_chat', 'sync_background_tasks'].includes(event)
        || !['manager-fixture', 'worker-chat'].includes(payload.chat_id)) {
        socketErrors.push({ event, payload });
      }
    });
    socket.on('leave_chat', ({ chat_id }) => {
      leftChats.push(chat_id);
      if (chat_id === 'worker-chat') resolveWorkerLeft();
    });
    socket.on('join_chat', (_payload, ack) => ack({ status: 'joined', active_stream_id: null }));
    socket.on('sync_background_tasks', ({ chat_id }) => socket.emit('background_tasks', { chat_id, tasks: [] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const runtimeUrl = `http://127.0.0.1:${server.address().port}`;
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    callback({ cancel: !['file:', 'data:'].includes(url.protocol) && !(url.origin === runtimeUrl.replace('http:', 'ws:') && url.pathname === '/socket.io/') });
  });
  const win = new BrowserWindow({ show: false, width: 1100, height: 800, webPreferences: { backgroundThrottling: false } });
  const errors = [];
  win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
  const read = code => win.webContents.executeJavaScript(code, true);
  const settle = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const wait = async code => {
    const deadline = Date.now() + 5000;
    while (!await read(code)) {
      assert.ok(Date.now() < deadline, code + '\n' + await read('document.body.innerText') + '\n' + errors.join('\n'));
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const click = async expression => {
    await wait(`!!(${expression})`);
    await read(`(${expression}).scrollIntoView({ block: 'nearest', inline: 'nearest' })`);
    await settle();
    const point = await read(`(() => { const element = ${expression}; const rect = element.getBoundingClientRect(); return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }; })()`);
    await wait(`(${expression}).contains(document.elementFromPoint(${point.x}, ${point.y}))`);
    win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
    win.webContents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 });
  };
  const press = keyCode => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
    if (keyCode === 'Enter') win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
  };
  await win.loadFile(join(root, 'index.html'), { query: { runtimeUrl } });
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await wait('!!window.coordinatorTest && document.body.innerText.includes("Worker route")');
  assert.ok((await read('window.coordinatorTest.opened()')).includes('worker-project\u001fworker-chat'));
  await read('window.coordinatorTest.navigate("/manager/")');
  await wait('document.body.innerText.includes("Coordinator ready.")');
  if (scenario === 'models') {
    await click('document.querySelector("[data-composer-lower-controls] [data-model-picker-trigger]")');
    await wait('!!document.querySelector("[role=menu]")');
    assert.ok(await read('Array.from(document.querySelectorAll("[role=menuitem]")).some(item => item.textContent.includes("Model B") && item.getAttribute("aria-disabled") !== "true")'), 'Internal Coordinator exposes its verified Space model catalog');
    const modelB = 'Array.from(document.querySelectorAll("[role=menuitem]")).find(item => item.textContent.includes("Model B"))';
    await click(modelB);
    await wait('window.coordinatorTest.calls.some(call => call.method === "PATCH" && call.body.composer_preferences.llm_id === "model-b")');
    await read(`(${modelB}).focus()`);
    press('Right');
    await wait('!!document.querySelector("[data-slot=slider] input[type=range]")');
    await read('document.querySelector("[data-slot=slider] input[type=range]").focus()');
    press('End');
    await wait('window.coordinatorTest.calls.some(call => call.method === "PATCH" && call.body.composer_preferences.thinking_level === "high")');
  } else if (scenario === 'archive' || scenario === 'stale-archive') {
    assert.equal((await read('window.coordinatorTest.opened()')).includes('worker-project\u001fworker-chat'), false, 'Hidden worker is not a foreground chat');
    assert.ok((await read('window.coordinatorTest.panes()')).includes('worker-pane'));
    await read(`window.coordinatorTest.archive(${scenario === 'stale-archive'})`);
    await wait('window.coordinatorTest.calls.some(call => call.url.endsWith("/api/workspaces/worker-project/chats/worker-chat"))');
    if (scenario === 'stale-archive') {
      await read('window.coordinatorTest.account()'); await settle();
      await read('window.coordinatorTest.releaseArchive()'); await settle();
      assert.ok((await read('window.coordinatorTest.panels()')).includes('worker-pane'), 'A late old-account archive result cannot clear the new account UI');
    } else {
      await wait('!window.coordinatorTest.panes().includes("worker-pane")');
      assert.ok(!(await read('window.coordinatorTest.panels()')).includes('worker-pane'));
      assert.equal(await read('window.coordinatorTest.draft()'), '');
      assert.ok((await read('window.coordinatorTest.panels()')).includes('other-pane'), 'Another Runtime is untouched');
      assert.equal(await read('window.coordinatorTest.calls.some(call => /other-chat|stale-chat/.test(call.url))'), false);
      await read('window.coordinatorTest.navigate("/worker")');
      await wait('document.body.innerText.includes("Worker route")');
      assert.equal((await read('window.coordinatorTest.opened()')).includes('worker-project\u001fworker-chat'), false, 'Returning cannot revive the archived retained pane');
      await workerLeft;
      assert.ok(leftChats.includes('worker-chat'), 'Archiving also leaves the worker socket room');
    }
  } else if (scenario === 'activity') {
    await read('window.coordinatorTest.complete("visible-completion")');
    await wait('window.coordinatorTest.completedId() === "visible-completion"');
    assert.equal(await read('window.coordinatorTest.unread()'), false, 'Visible focused Coordinator completion is read');
    await read('window.touchHiddenDock()'); await settle();
    await read('window.coordinatorTest.complete("hidden-dock-update")');
    await wait('window.coordinatorTest.completedId() === "hidden-dock-update"');
    assert.equal(await read('window.coordinatorTest.unread()'), false, 'An unrelated hidden dock update cannot clear Coordinator visibility');
    await read('window.coordinatorTest.navigate("/worker")');
    await wait('document.body.innerText.includes("Worker route")');
    await read('window.coordinatorTest.complete("away-completion")');
    await wait('window.coordinatorTest.completedId() === "away-completion"');
    assert.equal(await read('window.coordinatorTest.unread()'), true, 'Leaving Coordinator releases active ownership');
    await read('window.coordinatorTest.navigate("/manager/")');
    await wait('document.body.innerText.includes("Coordinator ready.")');
    await wait('!window.coordinatorTest.unread()');
    assert.deepEqual(await read('window.coordinatorTest.active()'), { workspaceId: 'internal-manager', chatId: 'manager-fixture' });
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(socketErrors, []);
  await new Promise(resolve => io.close(resolve));
  console.log(JSON.stringify({ ok: true, scenario }));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
