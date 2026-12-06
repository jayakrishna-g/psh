import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  archiveStartedAt,
  continueInNewLogFile,
  desktopLogLevel,
  isDesktopLogFileName,
  logStamp,
  pruneLaunchLogs,
  startNewLaunchLog,
} from '../src/main/app/log-files.ts';
import {
  createRendererConsoleForwarder,
  isElectronLogConsoleLine,
  type RendererConsoleMessage,
} from '../src/main/app/renderer-console.ts';
import { listDesktopLogFiles } from '../src/main/services/runtime-manager.ts';
import { createRuntimeSetupLogLine } from '../src/main/workspaces/runtime-setup-log.ts';

test('packaged builds log at info, development at debug, and the env overrides both', () => {
  assert.equal(desktopLogLevel({}, true), 'info');
  assert.equal(desktopLogLevel({}, false), 'debug');
  assert.equal(desktopLogLevel({ CAIRNLY_DESKTOP_LOG_LEVEL: ' DEBUG ' }, true), 'debug');
  assert.equal(desktopLogLevel({ CAIRNLY_DESKTOP_LOG_LEVEL: 'loud' }, true), 'info');
});

test('every launch starts a new main.log; earlier ones are named by when they started', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cairnly-desktop-log-'));
  await writeFile(join(dir, 'main.log'), '[2026-10-10 01:15:00.000] [info]  [main] configured app identity: {}\n');
  await writeFile(join(dir, 'main.old.log'), '[2026-09-30 22:00:00.000] [info]  from an older version\n');
  // Same second as the main.log above: the second one gets a suffix.
  await writeFile(join(dir, 'main.2026-10-10_01-15-00.log'), '[2026-10-10 01:15:00.000] [info]  earlier\n');

  await startNewLaunchLog(dir);

  assert.deepEqual((await readdir(dir)).sort(), [
    'main.2026-09-30_22-00-00.log',
    'main.2026-10-10_01-15-00-2.log',
    'main.2026-10-10_01-15-00.log',
  ]);
  assert.match(await readFile(join(dir, 'main.2026-10-10_01-15-00-2.log'), 'utf8'), /configured app identity/);

  // An empty log from a launch that wrote nothing is dropped, not archived.
  await writeFile(join(dir, 'main.log'), '');
  await startNewLaunchLog(dir);
  assert.equal((await readdir(dir)).includes('main.log'), false);
  assert.equal((await readdir(dir)).length, 3);
});

test('a long launch continues in a new file named by when the full one started', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cairnly-desktop-log-'));
  const started = new Date(2026, 9, 10, 3, 38, 6).getTime();
  await writeFile(join(dir, 'main.log'), 'first part');
  assert.equal(continueInNewLogFile(join(dir, 'main.log'), started).archivedTo, join(dir, 'main.2026-10-10_03-38-06.log'));
  await writeFile(join(dir, 'main.log'), 'second part');
  assert.equal(continueInNewLogFile(join(dir, 'main.log'), started).archivedTo, join(dir, 'main.2026-10-10_03-38-06-2.log'));
  assert.equal(logStamp(started), '2026-10-10_03-38-06');
  assert.equal(archiveStartedAt('main.2026-10-10_03-38-06-2.log'), started);
  assert.equal(archiveStartedAt('main.log'), null);
  for (const name of ['main.log', 'main.2026-10-10_03-38-06.log', 'main.2026-10-10_03-38-06-2.log', 'main.old.log', 'main.1.log']) {
    assert.equal(isDesktopLogFileName(name), true, name);
  }
  for (const name of ['../main.log', 'main.log.bak', 'runtime.log', 'main.2026-10-10.log']) {
    assert.equal(isDesktopLogFileName(name), false, name);
  }
});

test('a launch that keeps logging stays within the same budget as earlier launches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cairnly-desktop-log-'));
  const started = new Date(2026, 9, 12, 16, 9, 0).getTime();
  const part = 'x'.repeat(1024);
  for (let second = 0; second < 30; second += 1) {
    await writeFile(join(dir, 'main.log'), part);
    await continueInNewLogFile(join(dir, 'main.log'), started + second * 1000).pruned;
  }
  await writeFile(join(dir, 'main.log'), 'still logging');

  const names = await readdir(dir);
  assert.equal(names.length, 11, 'main.log and the newest 10 parts');
  assert.ok(names.includes('main.log'));
  assert.ok(names.includes('main.2026-10-12_16-09-29.log'), 'the newest part stays');
  assert.ok(!names.includes('main.2026-10-12_16-09-19.log'));
});

test('only the newest launches are kept, within a size budget, and the newest always stays', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cairnly-desktop-log-'));
  for (let day = 1; day <= 12; day += 1) {
    await writeFile(join(dir, `main.2026-10-${String(day).padStart(2, '0')}_09-00-00.log`), 'x'.repeat(10));
  }
  await writeFile(join(dir, 'main.log'), 'this launch');

  await pruneLaunchLogs(dir, { keep: 10, budgetBytes: 1_000 });
  const kept = (await readdir(dir)).sort();
  assert.equal(kept.length, 11);
  assert.ok(kept.includes('main.log'), 'this launch is never pruned');
  assert.ok(!kept.includes('main.2026-10-02_09-00-00.log'));
  assert.ok(kept.includes('main.2026-10-03_09-00-00.log'));

  await pruneLaunchLogs(dir, { keep: 10, budgetBytes: 25 });
  assert.deepEqual((await readdir(dir)).sort(), [
    'main.2026-10-11_09-00-00.log',
    'main.2026-10-12_09-00-00.log',
    'main.log',
  ]);
  await pruneLaunchLogs(dir, { keep: 10, budgetBytes: 1 });
  assert.deepEqual((await readdir(dir)).sort(), ['main.2026-10-12_09-00-00.log', 'main.log']);
});

test('the Logs page lists this launch first, then earlier launches with their version', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cairnly-desktop-log-'));
  await writeFile(join(dir, 'main.log'), [
    "[2026-10-10 03:38:06.000] [info]  [main] configured app identity: { appId: 'com.cairnly.desktop' }",
    "[2026-10-10 03:38:06.100] [info]  [main] launch { version: '26.1010.0', variant: 'prod', pid: 3 }",
  ].join('\n'));
  await writeFile(join(dir, 'main.2026-10-10_01-15-00.log'), [
    "[2026-10-10 01:15:00.000] [info]  [main] configured app identity: { appId: 'com.cairnly.desktop' }",
    "[2026-10-10 01:15:00.100] [info]  [main] launch { version: '26.1009.2', pid: 2 }",
  ].join('\n'));
  await writeFile(join(dir, 'main.2026-10-10_02-00-00.log'), '[2026-10-10 02:00:00.000] [info]  [chat-browser] navigate {}');
  await writeFile(join(dir, 'runtime.log'), 'not a desktop log');

  const files = await listDesktopLogFiles(dir);
  assert.deepEqual(files.map((file) => [file.fileName, file.current, file.startsLaunch, file.version]), [
    ['main.log', true, true, '26.1010.0'],
    ['main.2026-10-10_02-00-00.log', false, false, null],
    ['main.2026-10-10_01-15-00.log', false, true, '26.1009.2'],
  ]);
  assert.equal(files[0].startedAt, new Date(2026, 9, 10, 3, 38, 6).getTime());
});

test('runtime setup logs one line per change instead of one per poll', () => {
  const line = createRuntimeSetupLogLine();
  const detail = { mode: 'packaged', command: '/runtime', expectedRuntimeVersion: '26.1009.2' };
  const polling = {
    phase: 'checking_health',
    message: 'Starting Cairnly.',
    detail: { ...detail, startup: { phase: 'initializing' } },
  };

  assert.equal(
    line({ phase: 'spawning', message: 'Asking Runtime CLI', detail }, 1),
    `[runtime-setup] spawning: Asking Runtime CLI ${JSON.stringify(detail)}`,
  );
  assert.equal(line(polling, 1), '[runtime-setup] checking_health/initializing: Starting Cairnly.');
  assert.equal(line(polling, 1), null);
  assert.equal(line(polling, 1), null);
  assert.equal(
    line({ ...polling, detail: { ...detail, startup: { phase: 'migrating', delayed: true } } }, 1),
    '[runtime-setup] checking_health/migrating (delayed): Starting Cairnly.',
  );
  assert.equal(
    line({ phase: 'ready', message: 'Runtime is ready', detail: { runtimeUrl: 'http://127.0.0.1:1' } }, 1),
    '[runtime-setup] ready: Runtime is ready {"runtimeUrl":"http://127.0.0.1:1"}',
  );
  // A new startup run logs its first event in full even when it repeats.
  assert.match(line(polling, 2) ?? '', /^\[runtime-setup\] checking_health\/initializing: Starting Cairnly\. \{"mode"/);
});

test('renderer console lines electron-log printed itself are not copied into main.log again', () => {
  // The development echo of a main-process entry, and its runaway re-copies.
  assert.equal(isElectronLogConsoleLine('16:10:24.751 › [updater] check failed'), true);
  assert.equal(isElectronLogConsoleLine('16:10:24.751 › [renderer:main] 16:10:24.749 › [renderer:main] …'), true);
  // A renderer `log.warn` with a scope, which electron-log sends to main itself.
  assert.equal(isElectronLogConsoleLine('09:05:01.002 (browser)   › capture failed'), true);
  // Plain console output from the renderer is still copied.
  assert.equal(isElectronLogConsoleLine('Warning: Each child in a list should have a unique "key" prop.'), false);
  assert.equal(isElectronLogConsoleLine('Uncaught TypeError: x is not a function'), false);
  assert.equal(isElectronLogConsoleLine('12:30 meeting › moved'), false);
});

function recordForwarder() {
  const lines: string[] = [];
  let clock = 0;
  const forwarder = createRendererConsoleForwarder((level, ...parts) => lines.push(`${level} ${parts.join(' ')}`), () => clock);
  // Shaped like Electron's `console-message` event.
  const forward = (level: RendererConsoleMessage['level'], message: string, lineNumber: number, sourceId: string) =>
    forwarder({ level, message, lineNumber, sourceId });
  return { lines, forward, advance: (ms: number) => { clock += ms; } };
}

test('the development echo of a main entry is not copied back, so it cannot loop', () => {
  const { lines, forward } = recordForwarder();
  // What the echo of `[renderer:main] …` looks like in the renderer console.
  forward('warning', '16:10:24.751 › [renderer:main] Warning: something', 366, 'http://localhost:5175/node_modules/.vite/deps/electron-log_renderer.js?v=1');
  forward('error', '16:10:24.752 › [updater] check failed', 366, 'electron-log_renderer.js');
  assert.deepEqual(lines, []);

  forward('warning', 'Warning: something', 12, 'http://localhost:5175/src/App.tsx?t=1');
  assert.deepEqual(lines, ['warn Warning: something (App.tsx:12)']);
});

test('renderer warnings are collapsed when repeated and capped per window', () => {
  const { lines, forward, advance } = recordForwarder();
  forward('info', 'info is not copied', 1, '');
  forward('error', 'boom', 1, '');
  forward('error', 'boom', 1, '');
  forward('error', 'boom', 1, '');
  forward('warning', 'next', 1, '');
  assert.deepEqual(lines, ['error boom', 'warn previous message repeated 2 more time(s)', 'warn next']);

  lines.length = 0;
  for (let index = 0; index < 250; index += 1) forward('warning', `distinct ${index}`, 1, '');
  assert.equal(lines.length, 98, 'the window already wrote 2 of its 100 lines');
  advance(10_000);
  forward('warning', 'after the window', 1, '');
  assert.deepEqual(lines.slice(-2), ['warn 152 more renderer message(s) were not logged', 'warn after the window']);
});
