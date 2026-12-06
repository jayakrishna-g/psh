const assert = require('node:assert/strict');
const { join } = require('node:path');
const { createServer } = require('node:http');
const { Server } = require('socket.io');
const { writeFile } = require('node:fs/promises');
const { app, BrowserWindow, session } = require('electron');
const root = process.argv[2];
const debug = message => { if (process.env.CAIRNLY_MANAGER_UI_DEBUG) console.log('Manager fixture:', message); };
debug('Electron entry');
app.setName('Cairnly Manager E2E');
app.setPath('userData', join(root, 'electron-profile'));
app.disableHardwareAcceleration();
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  debug('Electron ready');
  const server = createServer();
  const io = new Server(server);
  const socketErrors = [];
  const prompts = [];
  io.on('connection', socket => {
    socket.onAny((event, payload) => {
      if (!['join_chat', 'leave_chat', 'sync_background_tasks', 'prompt'].includes(event) || payload.chat_id !== 'manager_fixture1234') {
        socketErrors.push({ event, payload });
      }
    });
    socket.on('join_chat', (_payload, ack) => ack({ status: 'joined', active_stream_id: null }));
    socket.on('sync_background_tasks', ({ chat_id }) => socket.emit('background_tasks', { chat_id, tasks: [] }));
    socket.on('prompt', (payload, ack) => {
      prompts.push(payload.prompt);
      const identity = { chat_id: payload.chat_id, submission_id: payload.submission_id, stream_id: 'plain-coordinator-message' };
      ack({ accepted: true, ...identity });
      socket.emit('prompt_committed', { ...identity, user_message_id: 'plain-coordinator-user', seq: 1 });
      socket.emit('done', { ...identity, seq: 2 });
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const runtimeUrl = `http://127.0.0.1:${server.address().port}`;
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    callback({ cancel: !['file:', 'data:'].includes(url.protocol) && !(url.origin === runtimeUrl.replace('http:', 'ws:') && url.pathname === '/socket.io/') });
  });
  const win = new BrowserWindow({ show: false, width: 1100, height: 800, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  const errors = [];
  const layoutWarnings = [];
  win.webContents.on('console-message', ({ level, message }) => {
    if (level !== 'error') return;
    // Match the shared dock harness: Chromium can defer nested resize
    // notifications to the next paint. Verify the layout settles below.
    if (message === 'ResizeObserver loop completed with undelivered notifications.') layoutWarnings.push(message);
    else errors.push(message);
  });
  win.webContents.on('render-process-gone', (_event, details) => { console.error('Manager renderer exited:', details.reason); app.exit(1); });
  debug('Loading renderer');
  await win.loadFile(join(root, 'index.html'), { query: { runtimeUrl } });
  debug('Renderer loaded');
  const run = async source => {
    try { return await win.webContents.executeJavaScript(source); }
    catch (cause) { throw new Error(`Renderer script failed: ${source}\n${errors.join('\n')}`, { cause }); }
  };
  const capture = async path => {
    await run('document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))');
    await writeFile(path, (await win.webContents.capturePage()).toPNG());
  };
  async function until(source) {
    for (let i = 0; i < 80; i++) { if (await run(source)) return; await delay(100); }
    throw new Error('Timed out: ' + source + '\n' + await run('document.body.innerText') + '\n' + errors.join('\n'));
  }
  const settle = () => run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const assertLayoutSettles = async () => {
    await run('Promise.allSettled(document.getAnimations().filter(item => item instanceof CSSTransition).map(item => item.finished))');
    await settle();
    const warningCount = layoutWarnings.length;
    const geometry = await run(`(async () => {
      const samples = [];
      for (let frame = 0; frame < 6; frame += 1) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        samples.push([...document.querySelectorAll('[data-manager-page], [data-transcript-rows], [data-composer-dock]')].map(element => {
          const rect = element.getBoundingClientRect();
          return { width: rect.width, height: rect.height, scrollHeight: element.scrollHeight };
        }));
      }
      return samples;
    })()`);
    assert.equal(geometry[0].length, 3, 'Measure the Coordinator page, transcript and composer');
    assert.ok(geometry.every(sample => JSON.stringify(sample) === JSON.stringify(geometry[0])), 'Coordinator layout settles across successive paints');
    assert.equal(layoutWarnings.length, warningCount, 'ResizeObserver notifications stop once Coordinator layout settles');
  };
  const click = async expression => {
    await until(`!!(${expression})`);
    await run(`(${expression}).scrollIntoView({ block: 'nearest', inline: 'nearest' })`);
    await settle();
    const point = await run(`(() => { const rect = (${expression}).getBoundingClientRect(); return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }; })()`);
    await until(`(${expression}).contains(document.elementFromPoint(${point.x}, ${point.y}))`);
    win.webContents.sendInputEvent({ type: 'mouseMove', ...point });
    win.webContents.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 });
  };
  await until("document.body.innerText.includes('API review needs your decision.')");
  assert.equal(await run("document.querySelector('header h1').textContent"), 'Space Assistant');
  assert.ok(await run("document.querySelector('header [data-sidebar=trigger]') !== null"), 'Coordinator can reopen the new off-canvas sidebar');
  await click("document.querySelector('header [data-sidebar=trigger]')");
  await until("document.querySelector('header [data-sidebar=trigger]') === null");
  assert.equal(await run("document.querySelector('[data-coordinator-intro]')"), null, 'A used conversation opens without the intro');
  await click("document.querySelector('[data-coordinator-intro-open]')");
  await until("document.querySelector('[data-coordinator-intro]')?.textContent.includes('Meet Space Assistant')");
  await click("document.querySelector('[data-coordinator-intro-dismiss]')");
  await until("document.querySelector('[data-coordinator-intro]') === null");
  assert.equal(await run("document.querySelector('[data-message-id=message_1] [data-slot=bubble]').getAttribute('data-variant')"), 'muted', 'Space Assistant replies use distinct message bubbles');
  assert.equal(await run("document.querySelector('aside')"), null, 'Space Assistant is one conversation without an extra chat rail');
  assert.equal(await run("[...document.querySelectorAll('button')].some(button => button.textContent.includes('Check now'))"), false, 'Progress requests use the conversation');
  assert.equal(await run("document.querySelector('[data-coordinator-chat-list-toggle]')"), null);
  assert.equal(await run("document.querySelector('[data-message-id=message_user]').getAttribute('data-align')"), 'end');
  assert.equal(await run("document.querySelector('[data-message-id=message_1]').getAttribute('data-align')"), 'start');
  assert.equal(await run("document.querySelector('[data-message-id=message_1] [data-coordinator-avatar]')"), null, 'Responses use the regular chat layout');
  assert.ok(await run("document.querySelector('[data-message-id=message_1] [data-slot=message-footer] .tabular-nums').textContent.length > 0"));
  assert.equal(await run("document.body.innerText.includes('Space Assistant internal reasoning')"), false);
  assert.equal(await run("document.body.innerText.includes('manager_overview') || document.body.innerText.includes('manager_actions')"), false);
  assert.ok(await run("document.querySelector('[data-message-id=message_1]').textContent.includes('Work details')"), 'Completed work is available in collapsed details');
  assert.ok(await run("document.querySelector('[data-message-id=message_tool_only]').textContent.includes('Work details')"), 'Tool-only turns retain accessible work details');
  assert.equal(await run("document.body.innerText.includes('Progress check')"), false, 'Saved internal check turns stay out of the conversation');
  assert.equal(await run("document.body.innerText.includes('Automatic observation. Use read-only management tools')"), false);
  assert.ok(await run("document.body.innerText.includes('Check API review progress')"));
  assert.equal(await run("['Routine background summary.', 'Nothing new for the user.', 'Worker completed: API review'].some(text => document.body.innerText.includes(text))"), false,
    'Background turns that published nothing stay out of the conversation');
  assert.ok(await run("document.querySelector('header').getBoundingClientRect().width >= 1000"));
  assert.equal(await run("window.managerCalls.some(call => /\\/api\\/manager\\/(actions|check)/.test(call))"), false, 'Opening the conversation starts no progress checks');
  assert.equal(await run("window.managerCalls.some(call => /\\/api\\/(skills|prompts|store\\/mcp-servers)/.test(call))"), false);
  assert.equal(await run("document.querySelectorAll('[data-composer-lower-controls] [role=combobox]').length"), 0);
  assert.equal(await run("document.querySelectorAll('[data-composer-add-menu], [data-composer-app-shot], [data-composer-expand]').length"), 0);
  assert.equal(await run("document.querySelector('[data-manager-approval-policy]')"), null);
  assert.ok(await run("document.querySelector('[data-conversation-date]')?.textContent.includes('October 4')"), 'Conversation days have a date marker');
  assert.ok(await run("document.querySelector('[role=navigation] button') !== null"), 'The Coordinator exposes the conversation navigation rail');
  assert.ok(await run("getComputedStyle(document.querySelector('.cairnly-chat-composer-frame')).backdropFilter.includes('blur')"), 'Coordinator uses the shared glass composer');
  assert.equal(await run("document.querySelector('[data-chat-details-card], [data-agents-strip]')"), null, 'Worker-only details and controls stay out of Coordinator');
  assert.equal(await run("document.querySelector('[data-composer-lower-controls] [data-model-brand]').getAttribute('data-model-brand')"), 'generic', 'The selected model retains its brand icon without provider metadata');
  await until("document.querySelector('[data-manager-details-card]') !== null");
  assert.ok(await run("document.querySelector('[data-manager-details-space]').textContent.trim().length > 0"), 'The card says where Space Assistant runs');
  await until("document.querySelector('[data-manager-details-count=working]') !== null");
  assert.equal(await run("document.querySelector('[data-manager-details-toggle]').getAttribute('aria-pressed')"), 'true');
  await click("document.querySelector('[data-manager-details-toggle]')");
  await until("document.querySelector('[data-manager-details-card]') === null");
  assert.equal(await run("document.querySelector('[data-manager-details-toggle]').getAttribute('aria-pressed')"), 'false');
  await click("document.querySelector('[data-manager-details-toggle]')");
  await until("document.querySelector('[data-manager-details-card]') !== null");
  assert.equal(await run("document.querySelector('[data-coordinator-assignments-toggle]').getAttribute('aria-expanded')"), 'false', 'Assignments stay collapsed until asked for');
  assert.equal(await run("document.querySelector('[data-coordinator-assignment]')"), null);
  await click("document.querySelector('[data-coordinator-assignments-toggle]')");
  await until("document.querySelectorAll('[data-coordinator-assignment]').length === 3");
  await assertLayoutSettles();
  assert.deepEqual(await run("[...document.querySelectorAll('[data-coordinator-assignment]')].map(row => row.getAttribute('data-coordinator-assignment'))"), ['input', 'tests', 'ci']);
  assert.ok(await run("document.querySelector('[data-coordinator-assignment=tests]').textContent.includes('Worker resumes when the task exits')"));
  await click("document.querySelector('[data-coordinator-assignments-toggle]')");
  await until("document.querySelectorAll('[data-coordinator-assignment]').length === 0");
  assert.equal(await run("document.querySelector('[data-coordinator-assignments-toggle]').getAttribute('aria-expanded')"), 'false');
  const statusCalls = await run("window.managerCalls.filter(call => call.endsWith('/worker-status')).length");
  await run('window.managerRefreshAssignments()');
  assert.equal(await run("window.managerCalls.filter(call => call.endsWith('/worker-status')).length"), statusCalls, 'A collapsed list does not fetch on invalidation');
  await click("document.querySelector('[data-coordinator-assignments-toggle]')");
  await until("document.querySelectorAll('[data-coordinator-assignment]').length === 3");
  const beforeScale = await run("[document.querySelector('[data-composer-lower-controls] button'), document.querySelector('[data-message-id=message_1] [data-slot=message-footer] .tabular-nums')].map(node => parseFloat(getComputedStyle(node).fontSize))");
  const previousRootFont = await run("document.documentElement.style.fontSize");
  await run("document.documentElement.style.fontSize = '24px'");
  await settle();
  const afterScale = await run("[document.querySelector('[data-composer-lower-controls] button'), document.querySelector('[data-message-id=message_1] [data-slot=message-footer] .tabular-nums')].map(node => parseFloat(getComputedStyle(node).fontSize))");
  await run(`document.documentElement.style.fontSize = ${JSON.stringify(previousRootFont)}`);
  await settle();
  assert.ok(afterScale.every((size, index) => Math.abs(size / beforeScale[index] - 1.5) < 0.01), 'Space Assistant model controls and timestamps respect the interface font scale');
  await run('window.managerAppendReply()');
  await until("document.querySelector('[data-message-id=message_new] [data-coordinator-assignments-toggle]') !== null");
  assert.equal(await run("document.querySelector('[data-message-id=message_new] [data-coordinator-assignments-toggle]').getAttribute('aria-expanded')"), 'false', 'A new reply starts collapsed');
  assert.equal(await run("document.querySelector('[data-message-id=message_1] [data-coordinator-assignments-toggle]').getAttribute('aria-expanded')"), 'true', 'An older list keeps the choice made on it');
  await assertLayoutSettles();
  await run('window.managerRestoreHistory()');
  await until("document.querySelectorAll('[data-coordinator-assignment]').length === 3");
  if (process.env.CAIRNLY_MANAGER_UI_SCREENSHOT) await capture(process.env.CAIRNLY_MANAGER_UI_SCREENSHOT);
  await run('window.managerLongHistory()');
  await until("document.querySelectorAll('[role=navigation] button').length === 41");
  await assertLayoutSettles();
  // Invoke the rail button directly: the rail follows the active stripe
  // while Chromium scrolls, so its hit target moves during synthetic clicks.
  await run("document.querySelector('[role=navigation] button').click()");
  await until("document.querySelector('[data-message-id=earlier_0]')?.getBoundingClientRect().top >= document.querySelector('[data-slot=message-scroller-viewport]').getBoundingClientRect().top");
  assert.ok(await run("document.body.innerText.includes('October 3')"), 'Rail navigation mounts earlier virtualized rows and their day marker');
  await run("[...document.querySelectorAll('[role=navigation] button')].at(-1).click()");
  await until("document.querySelector('[data-message-id=message_user]')?.getBoundingClientRect().top >= document.querySelector('[data-slot=message-scroller-viewport]').getBoundingClientRect().top");
  assert.ok(await run("document.querySelector('[data-message-id=message_user]').textContent.includes('Check API review progress')"), 'The last rail entry returns to the latest prompt');
  await run('window.managerRestoreHistory()');
  await until("document.querySelectorAll('[role=navigation] button').length === 1");
  await run("document.querySelector('[contenteditable=true]').focus()");
  await until("document.activeElement === document.querySelector('[contenteditable=true]')");
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Up' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Up' });
  await until("document.querySelector('[contenteditable=true]').textContent === 'Check API review progress'");
  const selectModifier = process.platform === 'darwin' ? 'meta' : 'control';
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: [selectModifier] });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: [selectModifier] });
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
  await until("document.querySelector('[contenteditable=true]').textContent === ''");
  win.setSize(760, 800);
  await until('window.innerWidth <= 760');
  assert.ok(await run('document.documentElement.scrollWidth <= window.innerWidth'));
  assert.ok(await run("document.querySelector('[contenteditable=true]').getBoundingClientRect().bottom <= window.innerHeight"));
  if (process.env.CAIRNLY_MANAGER_UI_SCREENSHOT) await capture(process.env.CAIRNLY_MANAGER_UI_SCREENSHOT.replace(/\.png$/, '-compact.png'));
  // Manager publishes bubbles while the ordinary stream owns network waits,
  // tool details and completion controls.
  win.setSize(1100, 800);
  const flow = '[data-message-id=message_flow]';
  const prose = `${flow} .cairnly-assistant-prose`;
  await run("window.managerFlow('opening')");
  await until(`document.querySelector('${flow} [role=status]')?.textContent.includes('Thinking')`);
  await run("window.managerFlow('reasoning')");
  await until(`document.querySelector('${flow} [data-manager-work]') !== null`);
  assert.equal(await run(`document.querySelector('${flow} [data-tool-row]')`), null);
  await run("window.managerFlow('tools')");
  await until(`document.querySelector('${prose}')?.textContent === 'I’ll check the latest updates.'`);
  assert.equal(await run(`document.querySelectorAll('${flow} [data-slot=bubble]').length`), 1, 'The published update has one bubble');
  assert.equal(await run(`document.querySelector('${flow} [data-slot=bubble]').getAttribute('data-variant')`), 'muted');
  assert.notEqual(await run(`getComputedStyle(document.querySelector('${flow} [data-slot=bubble-content]')).backgroundColor`), 'rgba(0, 0, 0, 0)');
  assert.equal(await run(`[...document.querySelectorAll('${prose}')].filter(node => node.textContent.trim()).length`), 1, 'Adjacent deltas form one prose block');
  assert.equal(await run(`document.querySelector('${flow} [data-tool-row]')`), null, 'Raw tools stay hidden while Manager works');
  await click(`document.querySelector('${flow} [data-manager-work] button')`);
  await until(`document.querySelector('${flow} [data-tool-row]') !== null`);
  await click(`document.querySelector('${flow} [data-manager-work] button')`);
  await run(`window.firstManagerProse = document.querySelector('${prose}')`);
  await run("Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false }); window.dispatchEvent(new Event('offline'))");
  await until(`document.querySelector('${flow} [role=status]')?.textContent.includes('Waiting for network')`);
  await run("Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true }); window.dispatchEvent(new Event('online'))");
  await until(`!document.querySelector('${flow} [role=status]')?.textContent.includes('Waiting for network')`);
  await run("window.managerFlow('answer')");
  await until(`[...document.querySelectorAll('${prose}')].filter(node => node.textContent.trim()).length === 2`);
  assert.equal(await run(`document.querySelector('${prose}') === window.firstManagerProse`), true, 'Earlier prose stays mounted while a new reply streams');
  assert.deepEqual(await run(`[...document.querySelectorAll('${prose}')].filter(node => node.textContent.trim()).map(node => node.textContent)`), ['I’ll check the latest updates.', 'API review needs your decision.']);
  await run(`window.finalManagerProse = [...document.querySelectorAll('${prose}')].filter(node => node.textContent.trim()).at(-1)`);
  await run("window.managerFlow('complete')");
  await until(`document.querySelector('${flow}').textContent.includes('Work details')`);
  assert.equal(await run(`[...document.querySelectorAll('${prose}')].at(-1) === window.finalManagerProse`), true, 'The final message stays mounted through completion');
  assert.equal(await run(`[...document.querySelectorAll('${prose}')].filter(node => node.textContent.trim()).length`), 2, 'Published messages remain visible as conversation bubbles');
  assert.equal(await run(`document.querySelector('${flow}').textContent.includes('Internal completion.')`), false);
  if (process.env.CAIRNLY_MANAGER_UI_SCREENSHOT) await capture(process.env.CAIRNLY_MANAGER_UI_SCREENSHOT.replace(/\.png$/, '-conversation.png'));
  await run("window.managerFlow('tools')");
  await run("window.managerFlow('stopped')");
  await until(`document.querySelector('${flow} [data-turn-outcome=stopped]') !== null`);
  if (!await run(`document.querySelector('${flow}').textContent.includes('I’ll check the latest updates.')`)) {
    await click(`[...document.querySelectorAll('${flow} button')].find(button => button.textContent.startsWith('Stopped'))`);
  }
  assert.ok(await run(`document.querySelector('${flow}').textContent.includes('I’ll check the latest updates.')`), 'Stopping preserves the partial reply');
  for (const [reason, outcome] of [['user_stopped', 'stopped'], ['interrupted', 'interrupted'], ['length', 'truncated'], ['error', 'failed']]) {
    await run(`window.managerOutcome(${JSON.stringify(reason)})`);
    await until(`document.querySelector('[data-message-id=message_outcome] [data-turn-outcome=${outcome}]') !== null`);
    if (outcome === 'failed') {
      assert.ok(await run("document.querySelector('[data-message-id=message_outcome] [data-turn-retry]') !== null"));
      assert.equal(await run("document.body.innerText.split('Space Assistant model unavailable').length - 1"), 1, 'The failed reply shows its error once');
    } else {
      assert.ok(await run("document.querySelector('[data-message-id=message_outcome] [data-turn-resume]') !== null"), 'An empty unfinished turn still offers Resume');
      assert.equal(await run("document.querySelector('[data-composer-action]').getAttribute('data-composer-action')"), 'resume');
    }
  }
  await run("window.managerFlow('tools')");
  await until(`document.querySelector('${flow} [data-manager-work]') !== null`);
  assert.equal(await run(`[...document.querySelectorAll('${prose}')].filter(node => node.textContent.trim()).length`), 1, 'Reattachment does not duplicate text');
  await run("window.managerFlow('approval')");
  await until("document.querySelector('[data-working-phase=approval]')?.textContent.includes('Waiting for your approval')");
  await run("window.managerFlow('complete')");
  await until("document.querySelector('[data-working-status][aria-hidden=false]') === null");
  await run("window.managerFlow('legacy')");
  await until(`document.querySelector('${prose}')?.textContent.includes('Saved Space Assistant reply.')`);
  assert.equal(await run(`[...document.querySelectorAll('${prose}')].filter(node => node.textContent.trim()).length`), 1);
  await run("document.querySelector('[contenteditable=true]').focus()");
  await win.webContents.insertText('/goal Check API review progress');
  await until("document.querySelector('[contenteditable=true]').textContent === '/goal Check API review progress'");
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  await until("window.managerCalls.some(call => call.endsWith('/goal')) || document.querySelector('[contenteditable=true]')?.textContent === ''");
  assert.equal(await run("window.managerCalls.some(call => call.endsWith('/goal'))"), false, 'Typed /goal cannot enable goal mode in Coordinator');
  assert.deepEqual(prompts, ['/goal Check API review progress'], 'Coordinator submits slash text as an ordinary message');
  await run("window.managerRouter.navigate({ to: '/workspace/ws-worker/chat/chat-worker' })");
  await until("document.body.innerText.includes('Worker opened')");
  assert.equal(await run("document.querySelector('[data-message-id=worker_user]').getAttribute('data-align')"), 'end');
  assert.equal(await run("document.querySelector('[data-message-id=worker_response] [data-slot=bubble]').getAttribute('data-variant')"), 'ghost');
  const workerWidths = await run("[document.querySelector('[data-message-id=worker_response] [data-slot=message-content]'), document.querySelector('[data-message-id=worker_response] [data-slot=bubble]'), document.querySelector('[data-message-id=worker_response] [data-slot=bubble-content]')].map(node => node.getBoundingClientRect().width)");
  assert.ok(workerWidths[0] > 0 && workerWidths.every(width => Math.abs(width - workerWidths[0]) < 1), 'Ordinary worker messages keep the full available width in rendered CSS');
  assert.equal(await run("document.querySelector('[data-message-id=worker_response] [data-coordinator-avatar]')"), null);
  assert.ok(await run("document.querySelector('[data-message-id=worker_response]').textContent.includes('Worked')"), 'Worker chats retain their tool disclosure');
  assert.equal(await run("document.querySelector('[data-coordinator-stream] [data-tool-row]')"), null, 'Manager work stays behind collapsed details');
  assert.ok(await run("document.querySelector('[data-coordinator-stream] [data-manager-work]') !== null"));
  console.log(JSON.stringify({ ok: true, calls: await run('window.managerCalls'), consoleErrors: errors, layoutWarnings: layoutWarnings.length }));
  assert.deepEqual(errors, []);
  assert.deepEqual(socketErrors, []);
  await new Promise(resolve => io.close(resolve));
  app.quit();
}).catch(error => { console.error(error.stack); app.exit(1); });
