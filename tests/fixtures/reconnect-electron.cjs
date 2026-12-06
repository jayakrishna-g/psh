const assert = require('node:assert/strict');
const { join } = require('node:path');
const { readFileSync, mkdirSync, writeFileSync } = require('node:fs');
const { app, BrowserWindow, session } = require('electron');
const root = process.argv[2];
const scenario = process.argv[3];
app.setName('Cairnly Reconnect E2E');
app.setPath('userData', join(root, 'electron-profile'));
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.disableHardwareAcceleration();
let nextId = 0;
const pending = new Map();
process.on('message', (message) => {
  const resolve = pending.get(message.id);
  pending.delete(message.id);
  resolve?.(message.result);
});
const control = (operation) => new Promise((resolve) => {
  const id = ++nextId;
  pending.set(id, resolve);
  process.send({ id, operation });
});
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

app.whenReady().then(async () => {
  // This test never contacts external accounts, providers, or user data.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    callback({ cancel: !(['file:', 'devtools:'].includes(url.protocol) || url.hostname === '127.0.0.1') });
  });
  const win = new BrowserWindow({ show: false, width: 1000, height: 720,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  const consoleErrors = [];
  win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') consoleErrors.push(message); });
  const read = (source) => win.webContents.executeJavaScript(source, true);
  const captureSubagent = async (name) => {
    if (!process.env.CAIRNLY_E2E_SCREENSHOT_DIR) return;
    mkdirSync(process.env.CAIRNLY_E2E_SCREENSHOT_DIR, { recursive: true });
    // DOM updates can precede the composited frame in this hidden window.
    await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const image = await win.webContents.capturePage();
    writeFileSync(join(process.env.CAIRNLY_E2E_SCREENSHOT_DIR, `${scenario}-${name}.png`), image.toPNG());
  };
  const applySubagentStyles = async () => {
    if (!process.env.CAIRNLY_E2E_CSS_PATH) return;
    await win.webContents.insertCSS(readFileSync(process.env.CAIRNLY_E2E_CSS_PATH, 'utf8'));
    await win.webContents.insertCSS('html,body,#root{height:100%;margin:0} #root{display:flex;flex-direction:column} [data-subagent-tasks]{flex:1;min-height:0;height:auto}');
  };
  const waitFor = async (source, message, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!await read(source)) {
      if (Date.now() > deadline) throw new Error(`${message}; ${JSON.stringify(await read('window.reconnectHarness?.state()'))}; console=${JSON.stringify(consoleErrors)}`);
      await delay(20);
    }
  };
  const editable = 'document.querySelector("[contenteditable=true]")';
  const stopButton = `document.querySelector(${JSON.stringify('button[aria-label="Stop generating"]')})`;
  const enterPrompt = async (text) => {
    await waitFor(`Boolean(${editable})`, 'composer must be editable');
    await read(`${editable}.focus()`);
    await win.webContents.insertText(text);
    await waitFor('!document.querySelector(".cairnly-chat-composer-send").disabled', 'send must become enabled');
    await read('document.querySelector(".cairnly-chat-composer-send").click()');
  };
  const waitForRuntimeIdle = async () => {
    const deadline = Date.now() + 10_000;
    while ((await control('state')).active) {
      assert.ok(Date.now() < deadline, 'Runtime must release its active turn');
      await delay(20);
    }
  };
  try {
    await win.loadFile(join(root, 'index.html'));
    await waitFor(`Boolean(window.reconnectHarness && ${editable})`, 'production composer must mount');
    if (scenario.startsWith('subagent-')) {
      await applySubagentStyles();
      const task = 'Object.values(window.reconnectHarness.state().subAgentTasks)[0]';
      await enterPrompt('Delegate the foreground command');
      await waitFor(`${task}?.text.includes('Incomplete child response')`, 'child SSE must reach the actual panel');
      assert.ok(await read('document.querySelector("[data-subagent-tool]")'), 'child command must render');
      await control('provider-offline');
      await waitFor(`${task}?.status === 'waiting_for_connection'`, 'child must wait for network', 15_000);
      assert.equal(await read(`${task}.text.includes('Incomplete child response')`), false, 'failed partial text must roll back');
      await waitFor('document.body.textContent.includes("Waiting for network")', 'waiting state must be visible');
      await captureSubagent('waiting');
      if (scenario === 'subagent-stop') {
        await waitFor(`Boolean(${stopButton})`, 'Stop must remain available');
        await read(`${stopButton}.click()`);
        await waitForRuntimeIdle();
        await control('provider-online');
        await delay(500);
        const durable = await control('state');
        assert.equal(durable.child_calls, 2, 'Stop must prevent another model send');
        assert.equal(durable.proof, 'ran\n', 'command must execute exactly once');
      } else {
        await control('disconnect');
        await waitFor('!window.reconnectHarness.state().connected', 'UI socket must disconnect');
        await control('reconnect');
        await waitFor('window.reconnectHarness.state().connected', 'UI socket must reconnect');
        await read('window.reconnectHarness.close()');
        await win.reload();
        await waitFor('Boolean(window.reconnectHarness)', 'fresh renderer must mount');
        await applySubagentStyles();
        await waitFor(`${task}?.status === 'waiting_for_connection'`, 'fresh renderer must restore child from Runtime snapshot');
        assert.ok(await read('document.querySelector("[data-subagent-tool]")'), 'completed tool must survive reload');
        // Outlast the old finite retry window with the actual 15-second probe
        // interval; no timer or provider exception is mocked in this test.
        await delay(25_000);
        assert.equal((await control('state')).child_calls, 2, 'offline probes must not spend model sends');
        await control('provider-online');
        await waitFor(`${task}?.status === 'completed'`, 'child must resume when connectivity returns', 25_000);
        await waitForRuntimeIdle();
        const durable = await control('state');
        assert.equal(durable.child_calls, 3);
        assert.equal(durable.proof, 'ran\n', 'completed command must never replay');
        assert.ok(JSON.stringify(durable.child_messages[2]).includes('command finished'), 'retry must retain completed tool result');
        assert.ok(!JSON.stringify(durable.child_messages[2]).includes('Incomplete child response'), 'failed text must not enter retried context');
        await read('document.querySelector("[data-subagent-tool] summary").click()');
        assert.ok(await read('document.querySelector("[data-subagent-tool]").open'), 'command result must expand');
        await waitFor(`Array.from(document.querySelectorAll('[data-subagent-tool] pre')).some(el => el.textContent.includes('command finished') && el.getBoundingClientRect().height > 0)`, 'successful command output must be visible');
        await captureSubagent('completed');
        assert.deepEqual(await read('window.reconnectHarness.state().errors'), [], 'no renderer exceptions');
      }
      await control('finish');
      const result = await control('state');
      console.log(JSON.stringify({ ok: true, scenario, childCalls: result.child_calls, proof: result.proof }));
      await read('window.reconnectHarness.close()');
      win.destroy(); app.exit(0); return;
    }
    const pendingAdmission = ['admission-timeout', 'cancel-admission'].includes(scenario);
    if (pendingAdmission) await control('disconnect');
    await enterPrompt('Renderer prompt');
    await waitFor('window.reconnectHarness.state().working', 'send must publish Working');
    if (scenario === 'cancel-admission') {
      await waitFor(`Boolean(${stopButton})`, 'production stop button must render');
      await read(`${stopButton}.click()`);
    }
    if (pendingAdmission) {
      await waitFor(`!window.reconnectHarness.state().working && Boolean(${editable})`, 'failed/cancelled admission must release composer');
      assert.match(await read(`${editable}.textContent`), /Renderer prompt/, 'unaccepted draft must remain');
      assert.ok(await read('window.reconnectHarness.state().error'), 'failed admission must be explained');
      await control('reconnect');
      // Retry the actual retained draft through the production button.
      await waitFor('!document.querySelector(".cairnly-chat-composer-send").disabled', 'retry must be enabled');
      await read('document.querySelector(".cairnly-chat-composer-send").click()');
    }
    await waitFor('JSON.stringify(window.reconnectHarness.state().messages).includes("Partial response.")', 'model progress must reach rendered state');
    if (scenario === 'server-disconnect') {
      await control('server-disconnect');
      await waitFor('!window.reconnectHarness.state().working && window.reconnectHarness.state().error', 'server disconnect must release Thinking with an actionable error');
      await control('finish');
      await waitForRuntimeIdle();
      // The next real Send must reconnect. No test-only reconnect API and
      // no reload is used to recover this terminal namespace disconnect.
    } else if (scenario === 'offline-stop') {
      await control('disconnect');
      await waitFor('!window.reconnectHarness.state().connected', 'offline Stop must use Socket.IO buffering');
      await waitFor(`Boolean(${stopButton})`, 'Stop must remain usable offline');
      await read(`${stopButton}.click()`);
      await waitFor('!window.reconnectHarness.state().working', 'offline Stop must immediately release the composer');
      await control('reconnect');
      await waitForRuntimeIdle();
      await control('finish');
    } else {
      if (scenario === 'streaming') await control('disconnect');
      if (scenario === 'blackhole') {
        await control('blackhole');
        assert.equal(await read('window.reconnectHarness.state().connected'), true, 'blackhole must not close the socket');
      }
      await control('finish');
      if (scenario === 'blackhole') {
        await waitFor('!window.reconnectHarness.state().connected', 'native heartbeat must detect silent loss');
      }
      if (['streaming', 'blackhole'].includes(scenario)) await control('reconnect');
    }
    await waitFor(`!window.reconnectHarness.state().working && Boolean(${editable})`, 'completion must release composer after reconnect', scenario === 'blackhole' ? 30_000 : 10_000);
    assert.equal(await read(`${editable}.textContent`), '', 'accepted draft must clear');
    await enterPrompt('Next message without reload');
    // Wait for the next message's own reply. The status still reads "done"
    // from the previous turn until the send starts, and the draft leaves the
    // composer as soon as the Runtime accepts it, before the model runs.
    await waitFor(`(() => {
      const { messages, status } = window.reconnectHarness.state();
      const sent = messages.findIndex((m) => m.role === 'user' && JSON.stringify(m).includes('Next message without reload'));
      return status === 'done' && sent >= 0
        && messages.slice(sent + 1).some((m) => m.role === 'assistant' && JSON.stringify(m).includes('Finished response.'));
    })()`, 'next message must complete');
    await waitFor(`Boolean(${editable}) && ${editable}.textContent === ""`, 'next draft must be accepted and editor unlocked');
    const state = await read('window.reconnectHarness.state()');
    assert.deepEqual(state.errors, [], 'no renderer exceptions');
    const durable = await control('state');
    assert.equal(durable.model_calls, 2, 'only two accepted prompts may invoke the model');
    console.log(JSON.stringify({ ok: true, scenario, modelCalls: durable.model_calls }));
    await read('window.reconnectHarness.close()');
    win.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error.stack || error);
    console.error(JSON.stringify({ consoleErrors }));
    win.destroy();
    app.exit(1);
  }
}).catch((error) => { console.error(error); app.exit(1); });
