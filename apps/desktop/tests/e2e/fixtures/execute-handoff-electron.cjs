const assert = require('node:assert/strict');
const { join } = require('node:path');
const { once } = require('node:events');
const { writeFile } = require('node:fs/promises');
const { app, BrowserWindow, session } = require('electron');

const root = process.argv[2];
const runtimeUrl = process.argv[3];
app.setName('Cairnly Execute Handoff Test');
app.setPath('userData', join(root, 'profile'));
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    callback({ cancel: !['file:', 'data:', 'devtools:'].includes(url.protocol)
      && url.origin !== runtimeUrl && url.origin !== runtimeUrl.replace('http:', 'ws:') });
  });
  const win = new BrowserWindow({
    show: false, width: 430, height: 640,
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false },
  });
  const errors = [];
  const layoutWarnings = [];
  win.webContents.on('console-message', ({ level, message }) => {
    if (level !== 'error') return;
    // Chromium defers ResizeObserver notifications to the next paint when
    // the nested dock resizes. Check that it settles below; retain every
    // other renderer error as a failure.
    if (message === 'ResizeObserver loop completed with undelivered notifications.') layoutWarnings.push(message);
    else errors.push(message);
  });
  const read = source => win.webContents.executeJavaScript(source, true);
  const installClipboardSpy = () => read("Object.defineProperty(navigator.clipboard, 'writeText', { value: async text => { window.copiedTerminalText = text; } })");
  const waitFor = async (source, timeout = 10000) => {
    const deadline = Date.now() + timeout;
    while (!(typeof source === 'function' ? await source() : await read(source))) {
      assert.ok(Date.now() < deadline, `Timed out: ${source}\n${errors.join('\n')}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  // xterm pauses rendering off screen, so its accessibility tree can lag the
  // parsed buffer. Read through the real copy control for lifecycle checks.
  // The isolated clipboard writer keeps these assertions off the OS clipboard.
  const terminalOutput = selector => read(`(async () => {
    const command = document.querySelector(${JSON.stringify(selector)} + ' [data-terminal-command] code')?.textContent ?? '';
    const button = document.querySelector(${JSON.stringify(selector)} + ' [data-terminal-command] button[aria-label="Copy command and output"]');
    if (!button || button.disabled) return '';
    window.copiedTerminalText = '';
    button.click();
    await Promise.resolve();
    const copied = window.copiedTerminalText;
    return copied.startsWith(command + '\\n') ? copied.slice(command.length + 1) : '';
  })()`);
  const waitForOutput = (selector, text) => waitFor(async () => (await terminalOutput(selector)).includes(text));
  const verifyTaskThemes = async (taskId) => {
    for (const [mode, surface] of [['light', '#e2f0ef'], ['dark', '#f6e6da'], ['light', '#888888'], ['dark', '#888888']]) {
      await read(`window.executeHandoff.setTheme(${JSON.stringify(mode)}, ${JSON.stringify(surface)})`);
      await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const styles = await read(`(() => {
        const card = document.querySelector('#dock [data-task="${taskId}"]').firstElementChild;
        const probe = document.createElement('div');
        probe.style.backgroundColor = 'hsl(var(--muted) / 0.2)';
        probe.style.color = 'hsl(var(--foreground))';
        document.body.appendChild(probe);
        const expected = { background: getComputedStyle(probe).backgroundColor, color: getComputedStyle(probe).color };
        probe.remove();
        return { expected, background: getComputedStyle(card).backgroundColor,
          color: getComputedStyle(card).color, weight: getComputedStyle(card.querySelector('[data-task-description]')).fontWeight,
          overflow: card.scrollWidth > card.clientWidth + 1,
          outputBackgrounds: [...card.querySelectorAll('[data-terminal-command], [data-terminal-output], .xterm-viewport, .xterm-scrollable-element')]
            .map(element => getComputedStyle(element).backgroundColor) };
      })()`);
      assert.equal(styles.background, styles.expected.background, `${mode} tasks use the same quiet surface as other dock content`);
      assert.equal(styles.color, styles.expected.color, `${mode} tasks inherit app text colors`);
      assert.equal(styles.weight, '400', 'Task descriptions retain normal app typography');
      assert.equal(styles.overflow, false, 'Task details fit the narrow dock');
      assert.ok(styles.outputBackgrounds.every(color => /^rgba\([\d., ]+, 0\)$/.test(color)), 'Command output shares the task surface');
      if (process.env.CAIRNLY_TASKS_PANEL_SCREENSHOT && surface !== '#888888') {
        const size = win.getContentSize();
        // Capture the production dock at a normal desktop size. The stacked
        // lifecycle fixtures above it are test scaffolding, not app chrome.
        const previous = await read(`(() => {
          const root = document.querySelector('#root');
          const dock = document.querySelector('#dock');
          const previous = { root: root.style.cssText, dock: dock.style.cssText,
            siblings: [...root.children].map(el => el.style.display) };
          [...root.children].forEach(el => { if (el !== dock) el.style.display = 'none'; });
          root.style.background = 'hsl(var(--background))';
          dock.style.height = '720px';
          return previous;
        })()`);
        try {
          win.setContentSize(1080, 744);
          await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
          await writeFile(process.env.CAIRNLY_TASKS_PANEL_SCREENSHOT.replace(/\.png$/, `-${taskId}-${mode}.png`),
            (await win.webContents.capturePage()).toPNG());
        } finally {
          await read(`(() => {
            const previous = ${JSON.stringify(previous)};
            const root = document.querySelector('#root');
            [...root.children].forEach((el, index) => { el.style.display = previous.siblings[index]; });
            root.style.cssText = previous.root;
            document.querySelector('#dock').style.cssText = previous.dock;
          })()`);
          win.setContentSize(...size);
          await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        }
      }
    }
    await read("window.executeHandoff.setTheme('light', null)");
  };
  const api = async (path, body) => {
    const response = await fetch(runtimeUrl + path, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const move = "document.querySelector('#foreground [data-execute-background-control] button')";
  const openForeground = async () => {
    const trigger = "document.querySelector('#foreground button[aria-expanded]')";
    await waitFor(`Boolean(${trigger})`);
    if (await read(`${trigger}.getAttribute('aria-expanded') === 'false'`)) await read(`${trigger}.click()`);
    await waitFor("!!document.querySelector('#foreground [data-terminal-output]')");
  };
  const stop = "document.querySelector('#background button[aria-label=\"Stop this shell\"]')";
  // Monitoring is task metadata: the runtime owns the subscription state and
  // the single Tasks panel shows it beside each task's output.
  const history = "document.querySelector('#dock [data-task-history-trigger]')";
  const monitorListening = listening => `window.executeHandoff.state().taskMonitors.some(monitor =>
    monitor.task_id === 'bg_1' && Boolean(monitor.listening) === ${listening})`;
  const showTasks = async () => {
    await read('window.executeHandoff.showDock()');
    await waitFor('window.executeHandoff.dock()?.ready');
    await read("window.executeHandoff.showTool('tasks')");
    await waitFor("window.executeHandoff.dock()?.active === 'tool-tasks'");
  };
  const openFinishedTasks = async () => {
    await waitFor(`!!${history}`);
    if (await read(`${history}.getAttribute('aria-expanded') === 'false'`)) {
      await read(`${history}.click()`);
    }
    await waitFor("!!document.querySelector('#dock [data-task=\"bg_1\"]')");
  };
  try {
    await win.loadFile(join(root, 'index.html'));
    await installClipboardSpy();
    await waitFor('!!window.executeHandoff');
    const scenarios = [
      { id: 'manual', timeout: 30 },
      { id: 'user-steering', timeout: 30, steer: true },
      { id: 'automatic', timeout: 1, automatic: true },
      { id: 'default-limit', default_timeout: true, automatic: true },
      { id: 'stoppable', timeout: 30, stop: true },
      { id: 'listening', timeout: 1, automatic: true, listen: true, wakes: 1 },
      { id: 'described', timeout: 1, automatic: true, listen: true, wakes: 1, description: 'Run regression tests', listen_options: { description: 'Wait for regression results' } },
      { id: 'unsubscribed', timeout: 1, automatic: true, listen: true, unsubscribe: true },
      { id: 'failed-listen', timeout: 1, automatic: true, listen: true, wakes: 1, exit_code: 7 },
      { id: 'successful-listen', timeout: 1, automatic: true, listen: true, wakes: 1 },
      // Stopping a watched task in Tasks drops its watch: the user's own stop
      // does not wake the agent.
      { id: 'cancelled-listen', timeout: 1, automatic: true, stop: true, listen: true },
      { id: 'exit-only', timeout: 1, automatic: true, listen: true, wakes: 1, progress_output: 'ERROR: READY & <finite>' },
    ].filter(scenario => !process.env.CAIRNLY_EXECUTE_HANDOFF_SCENARIOS || process.env.CAIRNLY_EXECUTE_HANDOFF_SCENARIOS.split(',').includes(scenario.id));
    assert.ok(scenarios.length > 0, 'At least one requested acceptance scenario must run');
    for (const scenario of scenarios) {
      const chatId = scenario.id;
      const shouldStop = !!scenario.stop;
      const listens = !!scenario.listen;
      const wakes = scenario.wakes ?? 0;
      const terminalStatus = shouldStop ? 'stopped' : scenario.exit_code ? 'failed' : 'completed';
      const expectedCalls = (listens ? 3 : 2) + wakes;
      await api(`/seed/${chatId}`, scenario);
      await read(`window.executeHandoff.open(${JSON.stringify(chatId)})`);
      await read(`window.executeHandoff.send(${JSON.stringify(chatId)})`);
      assert.equal(await read("!!document.querySelector('#foreground [data-terminal-output]')"), false,
        'A new command stays compact until opened');
      if (!scenario.automatic) {
        await waitFor(`Boolean(${move})`);
        assert.equal(await read("!!document.querySelector('#foreground [data-terminal-output]')"), false,
          'Send to background is reachable without opening the terminal');
      }
      await openForeground();
      await waitFor("window.executeHandoff.state().foregroundExecs.some(exec => exec.output.includes('before-handoff'))");
      const before = await api(`/state/${chatId}`);
      const foregroundStarted = Date.now();
      assert.equal(before.launches.length, 1);
      if (scenario.steer) {
        await read(`window.executeHandoff.sendText(${JSON.stringify(chatId)}, 'Use the steered instruction')`);
        await waitFor("document.querySelector('#queue [data-steer-prompt]')");
        await read("document.querySelector('#queue [data-steer-prompt]').click()");
        await waitFor("window.executeHandoff.state().queuedPrompts.length === 0 && window.executeHandoff.state().steeringPrompts.length === 1");
        await waitFor("/Sends at next step/.test(document.querySelector('#queue')?.textContent ?? '')");
        assert.equal((await api(`/state/${chatId}`)).model_calls, 1, 'Steering waits for the active tool');
        // Reload while the tool runs: the separate durable queue must reappear.
        const loaded = once(win.webContents, 'did-finish-load');
        win.reload();
        await loaded;
        await installClipboardSpy();
        await waitFor('!!window.executeHandoff');
        await read(`window.executeHandoff.open(${JSON.stringify(chatId)})`);
        await waitFor("window.executeHandoff.state().steeringPrompts.length === 1");
        await openForeground();
        await waitFor(`Boolean(${move})`);
      }
      if (scenario.default_timeout) {
        // The row announces the automatic handoff shortly before it happens.
        await waitFor("!!document.querySelector('#foreground [data-execute-background-countdown]')", 45000);
        assert.match(await read("document.querySelector('#foreground [data-execute-background-countdown]').textContent"),
          /^\d+s$/);
        assert.match(await read("document.querySelector('#foreground [data-execute-background-control] button').title"),
          /^Moves to background in \d+s$/);
        assert.ok(Date.now() - foregroundStarted >= 28000, 'The countdown appears only near the deadline');
        if (process.env.CAIRNLY_EXECUTE_CARD_SCREENSHOT) {
          await writeFile(process.env.CAIRNLY_EXECUTE_CARD_SCREENSHOT.replace(/\.png$/, '-countdown.png'),
            (await win.webContents.capturePage()).toPNG());
        }
      }
      if (!scenario.automatic) {
        assert.equal(await read(`${move}.closest('[data-execute-background-control]') !== null`), true,
          'Manual handoff sits on the command row');
        const fits = await read(`(() => { const box = ${move}.getBoundingClientRect();
          return box.left >= 0 && box.right <= innerWidth; })()`);
        assert.equal(fits, true, 'Handoff button must fit a narrow chat pane');
        if (process.env.CAIRNLY_EXECUTE_CARD_SCREENSHOT && chatId === 'manual') {
          await writeFile(process.env.CAIRNLY_EXECUTE_CARD_SCREENSHOT.replace(/\.png$/, '-control.png'),
            (await win.webContents.capturePage()).toPNG());
        }
        await read(`${move}.click(); ${move}?.click()`);
      }
      await waitFor(`!${move} && Boolean(${stop})`, scenario.default_timeout ? 65000 : 10000);
      if (scenario.default_timeout) {
        // Use real elapsed time and the omitted execute argument: shortening
        // the production default or killing at its deadline fails this check.
        assert.ok(Date.now() - foregroundStarted >= 58000, 'The default foreground wait must last 60 seconds');
        assert.ok(Date.now() - foregroundStarted < 65000, 'The default must hand off promptly at 60 seconds');
      }
      const chip = "document.querySelector('#foreground [data-execute-background-status]')";
      await waitFor(`${chip}?.textContent.includes('Running in background')`);
      assert.equal(await read("document.querySelector('#foreground [data-execute-background-control]') === null"), true,
        'Manual and automatic handoff remove the background control');
      if (process.env.CAIRNLY_EXECUTE_CARD_SCREENSHOT && chatId === 'manual') {
        await writeFile(process.env.CAIRNLY_EXECUTE_CARD_SCREENSHOT.replace(/\.png$/, '-handed-off.png'),
          (await win.webContents.capturePage()).toPNG());
      }
      if (chatId === 'manual') {
        // The handed-off command opens its own entry in Background tasks.
        await read('window.executeHandoff.showDock()');
        await waitFor('window.executeHandoff.dock()?.ready');
        await read(`${chip}.click()`);
        await waitFor("window.executeHandoff.dock()?.active === 'tool-tasks'");
        await waitFor("document.querySelector('#dock [data-tasks-panel]')?.dataset.selectedTaskId === 'bg_1'");
        await read("window.executeHandoff.closeTool('tool-tasks')");
      }
      await waitFor("window.executeHandoff.state().status === 'done'");
      const handedOff = await api(`/state/${chatId}`);
      assert.equal(await read("window.executeHandoff.state().messages.flatMap(message => message.contentParts).find(part => part.type === 'tool_call' && part.name === 'execute').shellId"), 'bg_1');
      assert.ok(handedOff.history.some(message => message.content_parts?.some(part => part.type === 'tool-result' && part.shell_id === 'bg_1')));
      assert.deepEqual(handedOff.launches, before.launches, 'Handoff must preserve the original process');
      assert.equal(handedOff.processes.length, 1);
      assert.equal(String(handedOff.processes[0].pid), before.launches[0]);
      assert.equal(handedOff.background[0].running, true);
      if (scenario.description) {
        assert.equal(handedOff.background[0].description, 'Run regression tests');
        assert.match(await read("document.querySelector('#foreground').textContent"), /Run regression tests/);
        assert.match(await read("document.querySelector('#background').textContent"), /Run regression tests/);
      }
      assert.equal(handedOff.model_calls, listens ? 3 : 2, 'The foreground tool returned so the turn could continue');
      assert.match(JSON.stringify(handedOff.history), /Command continues in background/);
      await waitForOutput('#background', 'before-handoff');
      assert.match(await terminalOutput('#background'), /before-handoff/);
      if (scenario.steer) {
        assert.ok(handedOff.model_inputs[1].includes('Use the steered instruction'));
        assert.ok(handedOff.model_inputs[1].some(input => input.includes('kind="steering"') && input.includes('source="user"')));
        await waitFor("document.querySelector('#steered-messages [data-message-steered]')");
        assert.match(await read("document.querySelector('#steered-messages').textContent"), /Steered/);
        assert.doesNotMatch(JSON.stringify(handedOff.history), /kind=\\"steering\\"/);
        assert.equal(handedOff.history.filter(message => message.metadata?.kind === 'steered').length, 1);
        assert.equal(await read("window.executeHandoff.state().steeringPrompts.length"), 0);
      }
      if (listens) {
        await waitFor(monitorListening(true));
        // The store updates before React renders the entry; wait for the DOM.
        await waitFor("Array.from(document.querySelectorAll('#task-activity button')).some(button => /monitored/.test(button.textContent))");
        const activityButtons = await read("Array.from(document.querySelectorAll('#task-activity button')).map(button => ({text: button.textContent, chip: button.hasAttribute('data-agents-chip'), top: button.getBoundingClientRect().top}))");
        const entries = activityButtons.filter(button => !button.chip);
        assert.equal(entries.length, 1, 'Tasks and monitoring share one entry point');
        assert.match(entries[0].text, /background task/);
        assert.match(entries[0].text, /monitored/);
        // The running command is a chip of its own, wearing the watch badge while the agent waits on it.
        assert.equal(activityButtons.length - entries.length, 1, 'Each running terminal is one chip');
        assert.ok(await read("!!document.querySelector('#task-activity [data-agents-chip-kind=\"terminal\"] [data-glyph-watch]')"),
          'A watched terminal wears the eye');
        if (process.env.CAIRNLY_AGENTS_STRIP_SCREENSHOT) {
          // Hover the chip for its card, as a mouse would.
          await read(`(() => {
            const chip = document.querySelector('#task-activity [data-agents-chip]');
            const init = { bubbles: true, cancelable: true, pointerType: 'mouse', pointerId: 1, isPrimary: true, relatedTarget: document.body };
            chip.dispatchEvent(new PointerEvent('pointerover', init));
            chip.dispatchEvent(new PointerEvent('pointerenter', { ...init, bubbles: false }));
          })()`);
          await waitFor("!!document.querySelector('[data-agents-card-kind=\"terminal\"]')");
          assert.match(await read("document.querySelector('[data-agents-card-kind=\"terminal\"]').innerText"), /Running/);
          await read("document.querySelector('#task-activity').scrollIntoView({ block: 'center' })");
          await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
          await writeFile(process.env.CAIRNLY_AGENTS_STRIP_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
          await read(`(() => {
            const chip = document.querySelector('#task-activity [data-agents-chip]');
            const init = { bubbles: true, cancelable: true, pointerType: 'mouse', pointerId: 1, isPrimary: true, relatedTarget: document.body };
            chip.dispatchEvent(new PointerEvent('pointerout', init));
            chip.dispatchEvent(new PointerEvent('pointerleave', { ...init, bubbles: false }));
          })()`);
          await waitFor("!document.querySelector('[data-agents-card-kind=\"terminal\"]')");
        }
        await showTasks();
        await waitFor("!!document.querySelector('#dock [data-task=\"bg_1\"] [data-task-monitored]')");
        if (scenario.description) assert.match(await read("document.querySelector('#dock [data-task=\"bg_1\"]').textContent"), /Run regression tests/);
        // The dock may still be settling its width when the card first appears.
        await waitFor("document.querySelector('#dock [data-task=\"bg_1\"] [data-task-description]').getBoundingClientRect().width >= 36",
          2000).catch(() => assert.fail('The task description retains visible space in a narrow panel'));
        assert.doesNotMatch(await read("document.querySelector('#dock [data-task=\"bg_1\"]').textContent"), /Running/,
          'The active group carries the usual task status without repeating it on every row');
        assert.match(await read("document.querySelector('#dock [data-task=\"bg_1\"]').textContent"), /Terminal/,
          'A task card shows its kind alongside the description');
        const pid = handedOff.background[0].pid;
        assert.ok(Number.isInteger(pid) && pid > 0, 'Runtime exposes the background process PID');
        assert.equal(await read("document.querySelector('#dock [data-task=\"bg_1\"] [data-task-pid]')?.textContent"), `PID ${pid}`,
          'The collapsed task card shows the PID of the same process after handoff');
        assert.ok(await read("!!document.querySelector('#dock [data-task=\"bg_1\"] [data-task-stop]')"),
          'Running tasks expose Stop without opening their output');
        if (process.env.CAIRNLY_TASKS_PANEL_SCREENSHOT && scenario.description) {
          const originalSize = win.getContentSize();
          try {
            win.setContentSize(960, 640);
            await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
            await read("document.querySelector('#dock').scrollIntoView({block: 'start'})");
            await writeFile(process.env.CAIRNLY_TASKS_PANEL_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
          } finally {
            win.setContentSize(...originalSize);
            await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
          }
        }
        await read("document.querySelector('#dock [data-task=\"bg_1\"] [data-task-open]').click()");
        await waitForOutput('#dock [data-task="bg_1"]', 'before-handoff');
        assert.match(await terminalOutput('#dock [data-task="bg_1"]'), /before-handoff/,
          'One click on the task reveals its output inline');
        assert.match(await read("document.querySelector('#dock [data-task=\"bg_1\"]').textContent"), /Notify on completion/,
          'The same click reveals monitoring details');
        if (scenario.listen_options?.description) assert.match(await read("document.querySelector('#dock [data-task=\"bg_1\"]').textContent"), /Wait for regression results/);
        if (scenario.description) await verifyTaskThemes('bg_1');
        assert.equal(await read("document.querySelectorAll('#dock [data-task=\"bg_1\"] button[aria-expanded]').length"), 1,
          'Expanded tasks have no second card to open');
        await read("document.querySelector('#dock [data-task=\"bg_1\"] button[aria-expanded]').click()");
        await waitFor("!document.querySelector('#dock [data-task=\"bg_1\"] [data-terminal-output]')");
        if (!scenario.unsubscribe && !scenario.stop) await read("window.executeHandoff.closeTool('tool-tasks')");
        if (wakes && process.env.CAIRNLY_EXECUTE_MONITOR_SCREENSHOT) {
          await read("document.querySelector('#task-activity').scrollIntoView()");
          await writeFile(process.env.CAIRNLY_EXECUTE_MONITOR_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
        }
      }
      if (scenario.unsubscribe) {
        await waitFor("!!document.querySelector('#dock [data-task=\"bg_1\"] button')");
        await read("document.querySelector('#dock [data-task=\"bg_1\"] [data-task-open]').click()");
        await waitFor("!!document.querySelector('#dock [data-task-monitor-stop]')");
        await read("document.querySelector('#dock [data-task-monitor-stop]').click()");
        await waitFor(monitorListening(false));
        assert.equal((await api(`/state/${chatId}`)).background[0].running, true);
        await waitFor("!document.querySelector('#dock [data-task=\"bg_1\"] [data-task-monitored]')")
          .catch(() => assert.fail('Stopping a watch removes its indicator without stopping the command'));
        await read("window.executeHandoff.closeTool('tool-tasks')");
      }
      if (scenario.progress_output) {
        await api(`/progress/${chatId}`, {});
        await waitFor("window.executeHandoff.state().backgroundTasks[0]?.output.includes('ERROR: READY & <finite>')");
        assert.equal((await api(`/state/${chatId}`)).model_calls, 3, 'Output and error words do not wake a running task');
        assert.equal((await api(`/state/${chatId}`)).background[0].running, true);
      }
      await api(`/release/${chatId}`, {});
      await waitFor("window.executeHandoff.state().backgroundTasks[0]?.output.includes('after-handoff')");
      if (shouldStop) {
        await waitForOutput('#background', 'after-handoff');
        if (listens) {
          await waitFor("!!document.querySelector('#dock [data-task=\"bg_1\"] button')");
          await read("document.querySelector('#dock [data-task=\"bg_1\"] [data-task-open]').click()");
          await waitFor("!!document.querySelector('#dock [data-task-stop]')");
          await read("document.querySelector('#dock [data-task-stop]').click()");
          await read("window.executeHandoff.closeTool('tool-tasks')");
        } else await read(`${stop}.click()`);
      }
      await waitFor(`!${stop}`);
      const finalChip = shouldStop ? 'Stopped in background'
        : scenario.exit_code ? `Failed in background · exit ${scenario.exit_code}` : 'Finished in background';
      await waitFor(`${chip}?.textContent.includes(${JSON.stringify(finalChip)})`);
      if (wakes) {
        await waitFor("document.querySelector('#notifications').textContent.includes('Woke up when the task completed.') && window.executeHandoff.state().status === 'done'");
      }
      // Moving from Running to Finished mounts a collapsed finished card.
      if (!(await read("!!document.querySelector('#background [data-terminal-output]')"))) {
        await read("document.querySelector('#background button').click()");
      }
      await waitForOutput('#background', 'after-handoff');
      const finished = await api(`/state/${chatId}`);
      assert.equal(finished.background[0].running, false);
      assert.equal(finished.processes[0].exit_code, shouldStop ? -15 : scenario.exit_code ?? 0);
      assert.deepEqual(finished.launches, before.launches);
      if (wakes) {
        assert.equal(finished.model_calls, expectedCalls, 'Only watched events wake the model, without polling tools');
        assert.equal(finished.wakeups.length, wakes);
        const payload = await read(`(() => {
          const task = new DOMParser().parseFromString(${JSON.stringify(finished.wakeups.at(-1))}, 'text/xml').querySelector('task');
          return { task_id: task.getAttribute('id'), exit_code: Number(task.querySelector('exit_code').textContent), output_tail: task.querySelector('output_tail').textContent };
        })()`);
        assert.equal(payload.task_id, 'bg_1');
        assert.equal(payload.exit_code, shouldStop ? -15 : scenario.exit_code ?? 0);
        assert.match(payload.output_tail, /before-handoff/);
        assert.match(payload.output_tail, /after-handoff/);
        assert.doesNotMatch(JSON.stringify(finished.history), /runtime_context|Runtime task notification/);
        assert.match(JSON.stringify(finished.history), new RegExp(`Task bg_1 ${terminalStatus}`));
        assert.equal(await read("document.querySelectorAll('#runtime-activity [data-task-wakeup]').length"), wakes,
          'Each automatic continuation has one readable wakeup marker');
        assert.match(await read("document.querySelector('#runtime-activity').textContent"), /Woke up automatically/);
        assert.doesNotMatch(await read("document.querySelector('#runtime-activity').textContent"), /Task bg_1/,
          'Task notifications belong in wakeup details rather than standalone chat rows');
        assert.doesNotMatch(await read("document.querySelector('#notifications').textContent"), /Task bg_1/);
        const wakeInfo = "document.querySelector('#runtime-activity [data-task-wakeup-info]')";
        assert.ok(await read(`!!${wakeInfo}`), 'Automatic wakeups expose an info control');
        await read(`${wakeInfo}.scrollIntoView({block:'center'})`);
        await read(`${wakeInfo}.click()`);
        await waitFor("!!document.querySelector('[data-task-wakeup-details]')");
        const details = await read("document.querySelector('[data-task-wakeup-details]').textContent");
        assert.match(details, /bg_1/);
        assert.match(details, scenario.listen_options?.description ? /Wait for regression results/ : /before-handoff/);
        if (process.env.CAIRNLY_EXECUTE_WAKEUP_DETAILS_SCREENSHOT) {
          await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
          await read("Promise.all(document.querySelector('[data-task-wakeup-details]').getAnimations().map(animation => animation.finished.catch(() => {})))");
          const bounds = await read("(() => { const r = document.querySelector('[data-task-wakeup-details]').getBoundingClientRect(); return {left:r.left, right:r.right, top:r.top, bottom:r.bottom, width:innerWidth, height:innerHeight}; })()");
          await writeFile(process.env.CAIRNLY_EXECUTE_WAKEUP_DETAILS_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
          assert.ok(bounds.left >= -1 && bounds.right <= bounds.width + 1 && bounds.top >= -1 && bounds.bottom <= bounds.height + 1,
            'Wakeup details fit in a narrow viewport: ' + JSON.stringify(bounds));
        }
        assert.doesNotMatch(details, /runtime_context|Continuing with pending updates/);
        await read(`${wakeInfo}.click()`);
        assert.doesNotMatch(await read("document.querySelector('#runtime-activity').textContent"), /runtime_context|Continuing with pending updates/);
        await waitFor(monitorListening(false));
        await showTasks();
        await waitFor(`!!${history}`);
        if (!shouldStop) {
          // A stopped task was last opened to stop it; restoring that
          // selection deliberately reopens its section.
          assert.equal(await read(`${history}.getAttribute('aria-expanded')`), 'false', 'Finished history defaults to collapsed');
          assert.equal(await read("!!document.querySelector('#dock [data-task=\"bg_1\"]')"), false,
            'Finished tasks do not crowd the running list');
        }
        if (process.env.CAIRNLY_EXECUTE_WAKEUP_SCREENSHOT) {
          await read("document.querySelector('#dock').scrollIntoView()");
          await writeFile(process.env.CAIRNLY_EXECUTE_WAKEUP_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
        }
        await openFinishedTasks();
        if (!shouldStop) {
          assert.equal(await read("document.querySelector('#dock [data-task=\"bg_1\"] button[aria-expanded]').getAttribute('aria-expanded')"), 'false',
            'Finished task details remain collapsed until requested');
        }
        if (scenario.exit_code) {
          assert.match(await read(`${history}.textContent`), /1 failed/);
        }
        await read("window.executeHandoff.closeTool('tool-tasks')");
        assert.doesNotMatch(await read("document.querySelector('#notifications').textContent"), /runtime_context|Runtime task notification/);
        assert.match(JSON.stringify(finished.history), /Woke up when the task completed/);

      }
      if (listens && !wakes) {
        await waitFor(`!(${monitorListening(true)})`);
        assert.equal((await api(`/state/${chatId}`)).model_calls, 3, 'Unsubscribed tasks must not wake the model');
      }
      assert.match(finished.background[0].output, new RegExp(`before-handoff pid=${before.launches[0]}`));
      assert.match(finished.background[0].output, new RegExp(`after-handoff pid=${before.launches[0]}`));
      // Rejoin through the real transport: retained tasks and persisted tool
      // history must restore the card and its handoff label.
      const reloaded = once(win.webContents, 'did-finish-load');
      win.reload();
      await reloaded;
      await waitFor('!!window.executeHandoff');
      await installClipboardSpy();
      await read(`window.executeHandoff.open(${JSON.stringify(chatId)})`);
      const record = await api(`/api/workspaces/ws1/chats/${chatId}`);
      if (chatId === 'manual') {
        for (const message of record.messages) for (const part of message.content_parts ?? []) {
          if (part.type === 'tool-result' && part.shell_id) part.result = 'The command continues in its background shell.';
        }
      }
      await read(`window.executeHandoff.hydrate(${JSON.stringify(record)})`);
      if (wakes) {
        await waitFor("document.querySelector('#notifications').textContent.includes('Woke up when the task completed.')");
        assert.equal(await read("document.querySelectorAll('#runtime-activity [data-task-wakeup]').length"), wakes,
          'Reload preserves each wakeup marker without duplication');
        assert.doesNotMatch(await read("document.querySelector('#runtime-activity').textContent"), /Task bg_1/,
          'Reload keeps task notifications inside wakeup details');
        assert.doesNotMatch(await read("document.querySelector('#notifications').textContent"), /Task bg_1/);
        await showTasks();
        await waitFor(`!!${history}`);
        if (!shouldStop) {
          assert.equal(await read(`${history}.getAttribute('aria-expanded')`), 'false', 'Reload keeps finished history quiet');
        }
        await openFinishedTasks();
        await read("window.executeHandoff.closeTool('tool-tasks')");
        const persistedWakeInfo = "document.querySelector('#runtime-activity [data-task-wakeup-info]')";
        await read(`${persistedWakeInfo}.click()`);
        await waitFor("!!document.querySelector('[data-task-wakeup-details]')");
        assert.match(await read("document.querySelector('[data-task-wakeup-details]').textContent"), scenario.listen_options?.description ? /Wait for regression results/ : /before-handoff/);
        await read(`${persistedWakeInfo}.click()`);
        assert.doesNotMatch(await read("document.querySelector('#notifications').textContent"), /runtime_context|Runtime task notification/);
        await waitFor(monitorListening(false));
        assert.equal((await api(`/state/${chatId}`)).model_calls, expectedCalls, 'Rejoining must not wake the agent again');
      }
      await waitFor(`${chip}?.textContent.includes(${JSON.stringify(finalChip)})`);
      assert.equal(await read("document.querySelector('#foreground [data-execute-background-control]') === null"), true,
        'Reloaded background commands do not restore the background control');
      await waitFor("!!document.querySelector('#background button')");
      if (!(await read("!!document.querySelector('#background [data-terminal-output]')"))) {
        await read("document.querySelector('#background button').click()");
      }
      await waitForOutput('#background', 'after-handoff');
    }
    // XML-looking user text remains ordinary visible conversation content.
    const xmlChat = scenarios.find(scenario => scenario.listen)?.id;
    if (xmlChat) {
      const userXml = '<runtime_context kind="lifecycle"><info>user-authored text</info></runtime_context>';
      await read(`window.executeHandoff.open(${JSON.stringify(xmlChat)})`);
      await read(`window.executeHandoff.sendText(${JSON.stringify(xmlChat)}, ${JSON.stringify(userXml)})`);
      await waitFor("window.executeHandoff.state().status === 'done'");
      await waitFor("(document.querySelector('#notifications')?.textContent ?? '').includes('<info>user-authored text</info>')");
      assert.ok((await api(`/state/${xmlChat}`)).history.some(message => message.role === 'user' && message.content === userXml));
    }
    // Exercise the normal nested workbench, including persisted restoration.
    await read('window.executeHandoff.showDock()');
    await waitFor('window.executeHandoff.dock()?.ready');
    // A persisted empty layout respects a previously closed panel. Reopen it
    // through the same action as the task entry above the composer.
    await read("window.executeHandoff.showTool('tasks')");
    await waitFor("window.executeHandoff.dock()?.active === 'tool-tasks'");
    await read("document.querySelector('#dock').scrollIntoView()");
    assert.match(await read("document.querySelector('#dock').innerText"), /Background tasks/);
    await read('window.executeHandoff.seedSubagents()');
    await read("(() => { const trigger = document.querySelector('#dock [data-task-history-trigger]'); if (trigger?.getAttribute('aria-expanded') === 'false') trigger.click(); })()");
    await waitFor("!!document.querySelector('#dock [data-task=\"child-a\"] button')");
    assert.equal(await read("document.querySelector('#dock [data-task-history-trigger]').parentElement.parentElement.querySelector('[data-task]')?.getAttribute('data-task')"),
      'long-task', 'A long-running task that just finished leads the bounded finished list');
    await read("document.querySelector('#dock [data-task=\"child-a\"] [data-task-open]').click()");
    await waitFor("window.executeHandoff.dock()?.active === 'tool-tasks'");
    await waitFor("!!document.querySelector('#dock [data-task=\"child-a\"] [data-subagent-result]')");
    assert.match(await read("document.querySelector('#dock [data-task=\"child-a\"] [data-subagent-result]').textContent"), /Result for Selected child/,
      'A completed subagent result appears after one click without a second disclosure');
    await verifyTaskThemes('child-a');
    assert.ok(await read("!!document.querySelector('#dock [data-task=\"child-b\"]')"),
      'Opening task details keeps sibling tasks visible');
    assert.equal((await read('window.executeHandoff.dock()')).panels.filter(panel =>
      ['tool-tasks', 'tool-monitor', 'tool-subagent', 'tool-background'].includes(panel.id)).length, 1,
      'Task details reuse the single Tasks panel across commands, monitors and subagents');
    await read("document.querySelector('#dock [data-task=\"child-a\"] button[aria-expanded]').click()");
    await read('window.executeHandoff.restoreTaskState()');
    await read("window.executeHandoff.showTool('monitor')");
    await read("(() => { const trigger = document.querySelector('#dock [data-task-history-trigger]'); if (trigger?.getAttribute('aria-expanded') === 'false') trigger.click(); })()");
    await waitFor("!!document.querySelector('#dock [data-task=\"bg_1\"] button')");
    await read("document.querySelector('#dock [data-task=\"bg_1\"] [data-task-open]').click()");
    await waitFor("window.executeHandoff.dock()?.active === 'tool-tasks'");
    await waitForOutput('#dock [data-task="bg_1"]', 'after-handoff');
    assert.match(await terminalOutput('#dock [data-task="bg_1"]'), /after-handoff/);
    await read('window.executeHandoff.remountDock()');
    await waitForOutput('#dock [data-task="bg_1"]', 'after-handoff');
    assert.match(await terminalOutput('#dock [data-task="bg_1"]'), /after-handoff/,
      'Restoring a selected finished task also opens its section and output');
    await read("document.querySelector('#dock [data-task=\"bg_1\"] button[aria-expanded]').click()");
    await read("window.executeHandoff.showTool('monitor')");
    const monitorGroup = (await read('window.executeHandoff.dock()')).panels[0].group;
    assert.equal(await read("window.executeHandoff.showTool('plan')"), true);
    await waitFor("window.executeHandoff.dock()?.active === 'tool-plan'");
    let dock = await read('window.executeHandoff.dock()');
    assert.equal(dock.groups, 1, 'A monitor-only dock provides the group for another tool');
    assert.equal(dock.panels.find(panel => panel.id === 'tool-plan').group, monitorGroup);
    await read("window.executeHandoff.showTool('monitor')");
    await read('window.executeHandoff.remountDock()');
    await waitFor("window.executeHandoff.dock()?.active === 'tool-tasks'");
    dock = await read('window.executeHandoff.dock()');
    assert.equal(dock.groups, 1);
    assert.equal(dock.panels.length, 2, 'Restoration keeps both tools without a duplicate monitor');
    assert.match(await read("document.querySelector('#dock').innerText"), /Background tasks/);
    // A resident async task is rendered and stopped through the real Runtime,
    // independently of the parent's already-finished turn.
    const activeChat = xmlChat || scenarios.at(-1).id;
    const beforeChild = await api(`/state/${activeChat}`);
    const assistantReplies = await read("window.executeHandoff.state().messages.filter(message => message.role === 'assistant' && message.content).length");
    const child = await api(`/seed-subagent/${activeChat}`, {});
    await waitFor("!!document.querySelector('#dock [data-task=\"child-control\"] [data-task-stop]')");
    assert.match(await read("document.querySelector('#dock [data-task=\"child-control\"]').textContent"), /Agent/);
    // A running step reads as the transcript's own in-flight row: its label shimmers.
    const childCommandRow = "document.querySelector('#dock [data-task=\"child-control\"] [data-subagent-steps] [data-tool-row]')";
    const childCommandSpinner = `${childCommandRow}?.querySelector('.shimmer')`;
    await read("document.querySelector('#dock [data-task=\"child-control\"] [data-task-open]').click()");
    await waitFor(`!!${childCommandSpinner}`);
    await read("(() => { const stop = document.querySelector('#dock [data-task=\"child-control\"] [data-task-stop]'); stop.click(); stop.click(); })()");
    // Stopping a watched agent task in Tasks drops its watch: the user's own
    // stop wakes nobody. Allow one task poll for a wakeup that must not come.
    await waitFor(`window.executeHandoff.state().subAgentTasks['child-control']?.status === 'aborted'`);
    await waitFor(`!${childCommandSpinner} && !!${childCommandRow}`);
    await new Promise(resolve => setTimeout(resolve, 4000));
    const afterChild = await api(`/state/${activeChat}`);
    assert.equal(afterChild.subagent_tasks.find(task => task.task_id === child.task_id).exit_code, 130);
    assert.equal(afterChild.model_calls, beforeChild.model_calls, 'Stopping an agent task in Tasks wakes nobody');
    assert.equal(await read("window.executeHandoff.state().messages.filter(message => message.role === 'assistant' && message.content).length"),
      assistantReplies, 'No wakeup reply follows the user\'s own stop');
    const geometry = await read(`(async () => {
      const samples = [];
      for (let frame = 0; frame < 5; frame++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        const panel = document.querySelector('#dock [data-tasks-panel]');
        const rect = panel.getBoundingClientRect();
        samples.push({ width: rect.width, height: rect.height, scrollHeight: panel.scrollHeight });
      }
      return samples;
    })()`);
    assert.ok(geometry.every(sample => JSON.stringify(sample) === JSON.stringify(geometry[0])),
      'The Tasks panel settles across successive paints rather than continuing a resize loop');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ ok: true, scenarios: scenarios.map(scenario => scenario.id), layoutWarnings: layoutWarnings.length }));
    app.exit(0);
  } catch (error) {
    console.error(error, errors);
    console.error('Renderer state:', JSON.stringify(await read('window.executeHandoff.state()')));
    console.error('Renderer DOM:', await read('document.body.innerText'));
    app.exit(1);
  }
}).catch(error => { console.error(error); app.exit(1); });
