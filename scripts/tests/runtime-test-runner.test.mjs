import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { isolatedRuntimeTestEnvironment } from '../runtime-test-environment.mjs';
import { runWithinBudget } from '../runtime-test-scheduler.mjs';
import { runSuites } from '../test-suite-runner.mjs';

const exec = promisify(execFile);
const stack = resolve(import.meta.dirname, '../..');
const runner = join(stack, 'scripts/run-runtime-tests.mjs');
const ciRunner = join(stack, 'scripts/run-ci-tests.mjs');
const ciList = async (...args) => JSON.parse((await exec(process.execPath, [ciRunner, '--list', ...args])).stdout);

test('isolated test processes do not allocate from the host Linux native AIO quota', () => {
  const env = isolatedRuntimeTestEnvironment('/test-root', { CAIO_IMPL: 'linux', PATH: '/test-bin' });
  assert.equal(env.CAIO_IMPL, 'thread');
  assert.equal(env.PATH, '/test-bin');
});

test('all-platform CI owns Coordinator and its Git regressions exactly once in a serial group', async () => {
  const suites = JSON.parse((await exec(process.execPath, [runner, '--list', '--workers=4'])).stdout);
  assert.ok(suites.manager, 'all (including native Windows delegation) must select Manager');
  assert.ok(!suites.manager.args.includes('-n'), 'shared approvals and model fixtures remain serial');
  const paths = Object.values(suites).flatMap(suite => suite.args.filter(arg => arg.startsWith('tests/'))
    .map(arg => resolve(suite.cwd, arg)));
  const managerFiles = (await readdir(join(stack, 'apps/runtime/tests/manager'), { recursive: true }))
    .map(name => name.replaceAll('\\', '/')).filter(name => /(^|\/)test_[^/]+\.py$/.test(name));
  for (const relative of [...managerFiles.map(name => `tests/manager/${name}`),
    'tests/git/test_repository.py', 'tests/git/test_source_control.py', 'tests/git/test_worktrees.py',
    'tests/git/test_catalog.py', 'tests/git/test_metadata.py']) {
    const expected = resolve(stack, 'apps', 'runtime', relative);
    assert.equal(paths.filter(path => path === expected || expected.startsWith(path + '/')).length, 1, relative);
    assert.ok(suites.manager.args.some(arg => expected === resolve(suites.manager.cwd, arg)
      || expected.startsWith(resolve(suites.manager.cwd, arg) + '/')), relative);
  }
  const selected = JSON.parse((await exec(process.execPath, [runner, '--group=manager', '--list', '--workers=4'])).stdout);
  assert.deepEqual(Object.keys(selected), ['manager']);
  assert.deepEqual(selected.manager.args, suites.manager.args);
});

test('Coordinator CI invokes its selected paths and records interpreter failure', async t => {
  const reports = await mkdtemp(join(tmpdir(), 'cairnly-manager-runner-report-'));
  t.after(() => rm(reports, { recursive: true, force: true }));
  await assert.rejects(exec(process.execPath, [runner, '--group=manager', '--report-dir=' + reports],
    { env: { ...process.env, RUNTIME_TEST_PYTHON: join(reports, 'missing-python') } }), error => error.code === 1);
  const [result] = JSON.parse(await readFile(join(reports, 'manager-summary.json'), 'utf8'));
  assert.equal(result.group, 'manager');
  assert.equal(result.reason, 'spawn-error');
  assert.ok(result.args.includes('tests/manager'));
  assert.ok(result.args.includes('tests/git/test_worktrees.py'));
  assert.equal(result.command, join(reports, 'missing-python'));
  const log = await readFile(join(reports, 'manager.log'), 'utf8');
  assert.match(log, /ENOENT/);
  await rm(result.diagnosticRoot, { recursive: true, force: true });
});

test('Desktop CI discovers every SSH regression and live-test entry exactly once', async () => {
  const suites = JSON.parse((await exec(process.execPath, [runner, '--group=desktop', '--list'])).stdout);
  const files = (await readdir(join(stack, 'apps/desktop/tests'))).filter(name => /^ssh-.*\.test\.mts$/.test(name));
  for (const file of files) {
    assert.equal(suites.desktop.args.filter(arg => arg === `tests/${file}`).length, 1, file);
  }
});

test('default and native Windows all selection own pure Coordinator Desktop regressions exactly once', async () => {
  for (const native of ['0', '1']) {
    const suites = JSON.parse((await exec(process.execPath, [runner, '--list'],
      { env: { ...process.env, CAIRNLY_RUN_STARTUP_E2E: native } })).stdout);
    const paths = Object.values(suites).flatMap(suite => suite.args
      .filter(arg => arg.startsWith('tests/')).map(arg => resolve(suite.cwd, arg)));
    for (const file of ['coordinator-assignments.test.mts', 'conversation-dates.test.mts', 'model-brand.test.mts',
      'manager-navigation.test.mts', 'manager-refresh.test.mts',
      'manager-chat-route.test.mts', 'chat-archive-cleanup.test.cjs',
      'chat-deep-link.test.mts', 'chat-link-actions.test.cjs',
      'workspace-manager-persistence.test.cjs', 'workspace-restore-navigation.test.cjs',
      'experimental-features.test.cjs']) {
      const expected = resolve(stack, 'apps/desktop/tests', file);
      assert.equal(paths.filter(path => path === expected).length, 1, `${file}: native=${native}`);
      assert.ok(suites.desktop.args.includes(`tests/${file}`), file);
    }
    assert.equal(suites.desktop.args.some(arg => arg.endsWith('node-electron-test-stub.cjs')), native === '0');
    assert.ok(!suites.desktop.args.some(arg => arg.startsWith('tests/e2e/')),
      'prebuilt actual-main/renderer acceptance has its separate opt-in gate');
  }
});

test('make SSH gate includes retained-session regressions without enabling live hosts', { skip: process.platform === 'win32' }, async () => {
  assert.match((await exec('make', ['-n', '-C', stack, 'test-ssh'])).stdout, /run-ci-tests\.mjs --only=ssh:desktop/);
  const gate = (await ciList('--only=ssh:desktop')).suites['ssh:desktop'];
  const stdout = JSON.stringify(gate);
  for (const file of ['ssh-terminal-session.test.mts', 'ssh-terminal-lifecycle.test.mts',
    'ssh-session-channel.test.mts', 'ssh-session-python.test.mts', 'ssh-session-tunnel.test.mts',
    'ssh-runtime-forward.test.mts', 'ssh-host-relay.test.mts', 'ssh-command-runner.test.mts',
    'ssh-authentication-views.test.mts', 'ssh-terminal-password.test.mts', 'ssh-terminal-session-live.test.mts']) {
    assert.ok(stdout.includes(`tests/${file}`), file);
  }
  assert.ok(!stdout.includes('CAIRNLY_RUN_SSH_LIVE=1'));
  const live = await exec('make', ['-n', '-C', stack, 'test-ssh-live']);
  assert.ok(live.stdout.includes('CAIRNLY_RUN_SSH_LIVE=1'));
  assert.ok(live.stdout.includes('ssh-terminal-session-live.test.mts'));
});

test('the generic test gate installs without compiling desktop native modules', async () => {
  const node = (await ciList()).setup.find(chain => chain.name === 'node').steps.map(step => [step.command, ...step.args].join(' '));
  assert.deepEqual(node, ['pnpm install --frozen-lockfile --ignore-scripts', 'pnpm exec install-electron', 'pnpm --filter cairnly-runtime-bindings run build',
    [process.execPath, join(stack, 'node_modules/playwright/cli.js'), 'install',
      ...(process.platform === 'linux' ? ['--with-deps'] : []), '--only-shell', 'chromium'].join(' ')]);
  assert.match(await readFile(join(stack, 'Makefile'), 'utf8'), /test-runtime-auth:\s*\n\s*@.*run-ci-tests\.mjs --setup --only=runtime-auth/);
});

test('the upstream stall runs alone and the rest of its reconnect file runs once', async () => {
  const suites = JSON.parse((await exec(process.execPath, [runner, '--list'])).stdout);
  const stall = suites['reconnect-stall'].args;
  const pattern = stall.find(arg => arg.startsWith('--test-name-pattern='))?.slice('--test-name-pattern='.length);
  assert.ok(pattern, 'the stall group must select its case by name');
  assert.ok(suites.reconnect.args.includes(`--test-skip-pattern=${pattern}`), 'reconnect must skip the stall case');
  assert.deepEqual(stall.filter(arg => arg.endsWith('.test.mts')), ['tests/runtime-reconnect.integration.test.mts']);
  // A renamed case would otherwise leave the stall group silently running nothing.
  assert.ok((await readFile(join(stack, 'tests/runtime-reconnect.integration.test.mts'), 'utf8')).includes(pattern));
  assert.deepEqual(suites['reconnect-stall'].env, suites.reconnect.env);
});

test('API, event, migration and installation contracts are selected exactly once', async () => {
  const suites = JSON.parse((await exec(process.execPath, [runner, '--list'])).stdout);
  // reconnect-stall runs one named case of a reconnect file (checked above).
  const paths = Object.entries(suites).filter(([name]) => name !== 'reconnect-stall').flatMap(([, suite]) => suite.args
    .filter(arg => arg.startsWith('tests/') || arg.startsWith('packages/runtime-bindings/tests/'))
    .map(arg => resolve(suite.cwd, arg)));
  for (const path of [
    'apps/runtime/tests/workspace_templates/test_http_router.py',
    'apps/runtime/tests/filesystem/test_http_router.py',
    'apps/runtime/tests/customization/test_router.py',
    'apps/runtime/tests/mr_hub/test_workspace_mr_routes.py',
    'apps/runtime/tests/skills/test_install_unified.py',
    'apps/runtime/tests/event_bus/test_core.py',
    'apps/runtime/tests/chat/stream/test_turn_events.py',
    'apps/runtime/tests/scratchpad/test_socket_error.py',
    'apps/runtime/tests/schemas/test_event_schemas.py',
    'apps/runtime/tests/customization/test_scope_migration.py',
    'apps/runtime/tests/harness/capabilities/memory/test_memory.py',
    'apps/runtime/tests/harness/capabilities/test_transcript_search.py',
    'apps/runtime/tests/harness/capabilities/test_transcript_limits.py',
    'apps/runtime/tests/harness/capabilities/test_builder.py',
    'apps/runtime/tests/integration/test_multi_turn.py',
    'apps/runtime/tests/integration/test_approval_unanswered.py',
    'apps/runtime/tests/test_text_search.py',
    'packages/runtime-bindings/tests/streaming/socket-transport-e2e.test.ts',
    'packages/runtime-bindings/tests/streaming/socket-reconnect.test.ts',
    'tests/chat-reconnect.integration.test.mts',
    'tests/runtime-reconnect.integration.test.mts',
    'apps/desktop/tests/remote-bootstrap.test.mts',
    'packages/cairnly-sdk/tests/test_socketio_stream_lock.py',
    'packages/cairnly-sdk/tests/test_socketio_parallel_chats.py',
  ]) {
    const file = resolve(stack, path);
    assert.equal(paths.filter(selected => file === selected || file.startsWith(selected + '/')).length, 1, path);
  }
});

test('CI selection includes every bindings test and explicitly enables the real process boundary', async () => {
  const { stdout } = await exec(process.execPath, [runner, '--list']);
  const suites = JSON.parse(stdout);
  const files = (await readdir(join(stack, 'packages/runtime-bindings/tests/node-runtime'))).filter(name => name.endsWith('.test.ts'));
  const selected = [...suites.bindings.args, ...suites.process.args, ...suites.installation.args];
  for (const file of files) assert.equal(selected.filter(arg => arg.endsWith('/' + file)).length, 1, file);
  assert.equal(suites.process.env.CAIRNLY_RUN_RUNTIME_CLI_E2E, '1');
  assert.equal(suites.installation.env.CAIRNLY_RUN_RUNTIME_CLI_E2E, '1');
  assert.ok(suites.python.args.includes('tests/cli'));
  assert.ok(suites.api.args.includes('tests/runtime/test_api.py'));
  assert.ok(suites.api.args.includes('tests/runtime/test_chat_recovery_api.py'));
  assert.ok(suites.api.args.includes('tests/runtime/test_structured_errors.py'));
  assert.ok(suites.api.args.includes('tests/runtime/test_observability_off.py'));
  assert.equal(suites.api.command, suites.python.command);
  assert.ok(suites.python.args.includes('tests/runtime/test_ssh_upgrade_e2e.py'));
  assert.match(await readFile(join(stack, 'Makefile'), 'utf8'), /test-runtime-startup:[^\n]*\n\s*@.*run-runtime-tests\.mjs/);
  // `make test` runs the single CI script, which includes every group.
  assert.match(await readFile(join(stack, 'Makefile'), 'utf8'), /^test:\n(?:\t.*\n)*\t@node scripts\/run-ci-tests\.mjs$/m);
  const ci = (await ciList()).suites;
  for (const name of Object.keys(suites)) assert.deepEqual(ci[name]?.args, suites[name].args, name);
});

test('every cwd the runner launches node --import tsx from declares tsx', async () => {
  // Node resolves bare `--import tsx` relative to the launched cwd, not the
  // runner's location. tsx is declared by several workspaces, but the package
  // manager hoists it to the repo root only opportunistically; an install
  // without those siblings (or a prod-only root install) has no tsx and every
  // suite dies before its first assertion. Each launching cwd must declare it.
  const suites = JSON.parse((await exec(process.execPath, [runner, '--list'])).stdout);
  const launchingCwds = new Set(Object.values(suites)
    .filter(suite => suite.args.includes('--import') && suite.args[suite.args.indexOf('--import') + 1] === 'tsx')
    .map(suite => suite.cwd));
  assert.ok(launchingCwds.size > 0, 'runner must still launch tsx suites');
  for (const cwd of launchingCwds) {
    const manifest = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'));
    const declared = { ...manifest.dependencies, ...manifest.devDependencies };
    assert.ok(declared.tsx, `${cwd} launches node --import tsx but does not declare tsx`);
  }
  // The lock must record tsx as a direct dependency of each declaring importer
  // so a locked install places it there regardless of sibling hoisting.
  const lock = await readFile(join(stack, 'pnpm-lock.yaml'), 'utf8');
  const importers = lock.slice(lock.indexOf('\nimporters:\n'), lock.indexOf('\npackages:\n'));
  for (const cwd of launchingCwds) {
    const key = relative(stack, cwd).replaceAll('\\', '/') || '.';
    const start = importers.indexOf(`\n  ${key}:\n`);
    assert.ok(start >= 0, `lock importer missing for ${key}`);
    const next = importers.slice(start + 1).search(/\n {2}\S/);
    const entry = next < 0 ? importers.slice(start) : importers.slice(start, start + 1 + next);
    assert.match(entry, /\n {6}tsx:\n {8}specifier: [^\n]+\n {8}version: 4\.21\.0\n/, `lock does not record tsx for ${key}`);
  }
});

test('every runtime test file is owned by the lifecycle, API or root HTTP gate', async () => {
  const { stdout } = await exec(process.execPath, [runner, '--list']);
  const suites = JSON.parse(stdout);
  const httpTests = ['tests/runtime/test_daemon_network_e2e.py'];
  const selected = [...suites.python.args, ...suites.api.args, ...httpTests];
  const files = (await readdir(join(stack, 'apps/runtime/tests/runtime'))).filter(name => /^test_.*\.py$/.test(name));
  for (const file of files) {
    const path = 'tests/runtime/' + file;
    assert.equal(selected.filter(arg => arg === path).length, 1, `${path} must run exactly once across these gates`);
  }
  const http = (await ciList('--only=http')).suites['http:python'];
  for (const path of httpTests) assert.ok(http.args.includes(path), path);
});

test('unknown CI group fails instead of running zero tests successfully', async () => {
  await assert.rejects(exec(process.execPath, [runner, '--group=typo']), error => {
    assert.match(error.stderr, /Unknown test group/);
    return error.code !== 0;
  });
});

test('every persistence test is owned by the lifecycle or storage gate', async () => {
  const { stdout } = await exec(process.execPath, [runner, '--list']);
  const suites = JSON.parse(stdout);
  assert.ok(suites.storage, 'database rebuild and storage recovery must be in CI');
  const selected = [...suites.python.args, ...suites.storage.args];
  const files = (await readdir(join(stack, 'apps/runtime/tests/persistence'))).filter(name => /^test_.*\.py$/.test(name));
  for (const file of files) {
    const path = 'tests/persistence/' + file;
    assert.equal(selected.filter(arg => arg === path).length, 1, `${path} must run exactly once`);
  }
});

test('artifact contracts run in CI without invoking release builds or uploads', async () => {
  const { stdout } = await exec(process.execPath, [runner, '--list']);
  const suites = JSON.parse(stdout);
  assert.ok(suites.artifacts, 'packaged Runtime manifest contracts must be in CI');
  assert.deepEqual(suites.artifacts.args.filter(arg => !arg.startsWith('--test-concurrency=')), ['--test',
    'scripts/tests/release-electron-mirror.test.mjs',
    'scripts/tests/runtime-smoke.test.mjs',
  ]);
  assert.equal(suites.artifacts.command, process.execPath);
  assert.deepEqual(suites.artifacts.env, {});
});

test('real SSH acceptance is reported by CI and only receives an explicit fixture opt-in', async () => {
  const normal = JSON.parse((await exec(process.execPath, [runner, '--list'],
    { env: { ...process.env, CAIRNLY_RUN_SSH_E2E: '0' } })).stdout).ssh;
  assert.ok(normal, 'the SSH acceptance suite must be visible in CI');
  assert.ok(normal.args.includes('tests/ssh/test_transport_e2e.py'));
  assert.deepEqual(normal.env, {});

  const env = { ...process.env, CAIRNLY_RUN_SSH_E2E: '1',
    CAIRNLY_SSH_E2E_TARGET: 'fixture@approved-host', CAIRNLY_SSH_E2E_IDENTITY: '/missing-ci-test-identity',
    CAIRNLY_SSH_E2E_REMOTE_PYTHON: '/fixture/bin/python', CAIRNLY_SSH_E2E_PORT: '2222',
    CAIRNLY_RUNTIME_AUTH_TOKEN: 'never-forward' };
  const optedIn = JSON.parse((await exec(process.execPath, [runner, '--group=ssh', '--list'], { env })).stdout).ssh;
  assert.deepEqual(optedIn.env, Object.fromEntries([
    'CAIRNLY_RUN_SSH_E2E', 'CAIRNLY_SSH_E2E_TARGET', 'CAIRNLY_SSH_E2E_IDENTITY', 'CAIRNLY_SSH_E2E_REMOTE_PYTHON', 'CAIRNLY_SSH_E2E_PORT',
  ].map(key => [key, env[key]])));
  await assert.rejects(exec(process.execPath, [runner, '--group=ssh'], { env }), error => {
    assert.match(error.stderr, /Missing SSH test identity/);
    return error.code !== 0;
  });
  await assert.rejects(exec(process.execPath, [runner, '--group=ssh'],
    { env: { ...env, CAIRNLY_SSH_E2E_TARGET: '' } }), error => {
      assert.match(error.stderr, /Missing SSH test fixture: CAIRNLY_SSH_E2E_TARGET/);
      return error.code !== 0;
    });
});

test('missing Python fails the CI gate and preserves a diagnostic report', async t => {
  const reports = await mkdtemp(join(tmpdir(), 'cairnly-runner-report-'));
  t.after(() => rm(reports, { recursive: true, force: true }));
  await assert.rejects(exec(process.execPath, [runner, '--group=python', '--report-dir=' + reports],
    { env: { ...process.env, RUNTIME_TEST_PYTHON: join(reports, 'missing-python') } }), error => error.code === 1);
  const [result] = JSON.parse(await readFile(join(reports, 'python-summary.json'), 'utf8'));
  assert.equal(result.exitCode, 1);
  assert.equal(result.reason, 'spawn-error');
  assert.match(await readFile(join(reports, 'python.log'), 'utf8'), /ENOENT/);
  assert.ok(result.diagnosticRoot.startsWith(join(tmpdir(), 'cairnly-ci-python-')));
  await rm(result.diagnosticRoot, { recursive: true, force: true });
});


test('isolation removes ambient database and identity overrides without losing native tool discovery', () => {
  const root = join(tmpdir(), 'cairnly-isolation-test');
  const inherited = { PATH: '/tools', SystemRoot: 'C:\\Windows', HOME: '/user',
    CAIRNLY_HOME: '/live/home', CAIRNLY_RUNTIME_URL: 'http://live-runtime', CAIRNLY_RUNTIME_AUTH_TOKEN: 'secret',
    DB_PATH: '/live/db', auth_path: '/live/auth', LOCK_PATH: '/live/lock', SCOPE_USER_ID: 'live-user',
    CLI_USER_EMAIL: 'live@example.test', PYAPP_INSTALL_DIR: '/live/pyapp',
    RUNTIME_LAUNCHER: '/live/launcher', UV_PROJECT_ENVIRONMENT: '/live/venv', PYTHONPATH: '/live/code' };
  const env = isolatedRuntimeTestEnvironment(root, inherited);
  assert.deepEqual(env, { PATH: '/tools', SystemRoot: 'C:\\Windows', HOME: '/user', LOAD_INFRA_ENV: '0', CAIO_IMPL: 'thread',
    CAIRNLY_HOME: join(root, 'home'), CAIRNLY_RUNTIME_HOME: join(root, 'runtime'),
    CAIRNLY_DATA_DIR: join(root, 'data'), CAIRNLY_LOG_DIR: join(root, 'logs') });
  assert.equal(inherited.DB_PATH, '/live/db');
});

test('native opt-in enables real Electron and never uses the Node fallback preload', async () => {
  const normal = JSON.parse((await exec(process.execPath, [runner, '--group=desktop', '--list'],
    { env: { ...process.env, CAIRNLY_RUN_STARTUP_E2E: '0' } })).stdout).desktop;
  assert.ok(normal.args.some(arg => arg.endsWith('node-electron-test-stub.cjs')));
  const native = JSON.parse((await exec(process.execPath, [runner, '--group=desktop', '--list'],
    { env: { ...process.env, CAIRNLY_RUN_STARTUP_E2E: '1' } })).stdout).desktop;
  assert.equal(native.env.CAIRNLY_RUN_STARTUP_E2E, '1');
  assert.ok(!native.args.some(arg => arg.endsWith('node-electron-test-stub.cjs')));
  assert.ok(native.args.includes('tests/runtime-startup-native.test.mts'));
  assert.ok(native.args.includes('tests/runtime-artifact-native.test.mts'));
});

test('explicit legacy upgrade fixtures survive isolation and invalid fixture paths fail closed', async () => {
  const env = { ...process.env, CAIRNLY_TEST_LEGACY_PACKAGE: '/missing-legacy-package-for-ci-test',
    CAIRNLY_TEST_LEGACY_PYTHON: '/missing-legacy-python-for-ci-test',
    CAIRNLY_TEST_PRELEASE_PYTHON: '/missing-prelease-python-for-ci-test', CAIRNLY_RUNTIME_TOKEN: 'not-a-fixture' };
  const selected = JSON.parse((await exec(process.execPath, [runner, '--group=python', '--list'], { env })).stdout).python;
  assert.equal(selected.env.CAIRNLY_TEST_LEGACY_PACKAGE, env.CAIRNLY_TEST_LEGACY_PACKAGE);
  assert.equal(selected.env.CAIRNLY_TEST_LEGACY_PYTHON, env.CAIRNLY_TEST_LEGACY_PYTHON);
  assert.equal(selected.env.CAIRNLY_TEST_PRELEASE_PYTHON, env.CAIRNLY_TEST_PRELEASE_PYTHON);
  assert.equal(selected.env.CAIRNLY_RUNTIME_TOKEN, undefined);
  await assert.rejects(exec(process.execPath, [runner, '--group=python'], { env }), error => {
    assert.match(error.stderr, /Missing test fixture/);
    return error.code !== 0;
  });
  const interpreterOnly = { ...env };
  delete interpreterOnly.CAIRNLY_TEST_LEGACY_PACKAGE;
  delete interpreterOnly.CAIRNLY_TEST_PRELEASE_PYTHON;
  await assert.rejects(exec(process.execPath, [runner, '--group=python'], { env: interpreterOnly }), error => {
    assert.match(error.stderr, /Missing test fixture: CAIRNLY_TEST_LEGACY_PYTHON/);
    return error.code !== 0;
  });
});

test('worker budget parallelizes isolated contracts and keeps lifecycle suites serial', async () => {
  const suites = JSON.parse((await exec(process.execPath, [runner, '--list', '--workers=3'])).stdout);
  for (const name of ['api', 'storage', 'events', 'sdk-events']) {
    const args = suites[name].args;
    assert.equal(args[args.indexOf('-n') + 1], '3', name);
    assert.ok(args.includes('--dist=loadfile'), name);
    assert.ok(args.includes('runtime_test_workers'), name);
  }
  // Each lifecycle case owns its temporary data/runtime tree, so cases are
  // spread individually; the two slow upgrade files would serialize per file.
  const lifecycle = suites.python.args;
  assert.equal(lifecycle[lifecycle.indexOf('-n') + 1], '3');
  assert.ok(lifecycle.includes('--dist=worksteal'));
  assert.ok(lifecycle.includes('runtime_test_workers'));
  assert.ok(!suites.ssh.args.includes('-n'));
  for (const name of ['process', 'installation', 'reconnect', 'reconnect-stall']) {
    assert.ok(suites[name].args.includes('--test-concurrency=1'), name);
  }
  for (const name of ['bindings', 'desktop', 'streaming']) {
    assert.ok(suites[name].args.includes('--test-concurrency=3'), name);
  }
  const serial = JSON.parse((await exec(process.execPath, [runner, '--list', '--workers=1'])).stdout);
  assert.ok(!serial.api.args.includes('-n'));
  assert.ok(!serial.python.args.includes('-n'));
  assert.ok(serial.bindings.args.includes('--test-concurrency=1'));
  const native = JSON.parse((await exec(process.execPath, [runner, '--list', '--workers=3'],
    { env: { ...process.env, CAIRNLY_RUN_STARTUP_E2E: '1' } })).stdout);
  assert.ok(native.desktop.args.includes('--test-concurrency=1'));
});

test('parallel runs stretch lifecycle deadlines unless CI pins the scale', async () => {
  const env = { ...process.env };
  delete env.CAIRNLY_TEST_TIMEOUT_SCALE;
  const list = async (args, extra = {}) => JSON.parse((await exec(process.execPath,
    [runner, '--group=python', '--list', ...args], { env: { ...env, ...extra } })).stdout).python.env;
  assert.equal((await list(['--workers=2', '--jobs=1'])).CAIRNLY_TEST_TIMEOUT_SCALE, '3');
  assert.equal((await list(['--workers=1', '--jobs=4'])).CAIRNLY_TEST_TIMEOUT_SCALE, '3');
  assert.equal((await list(['--workers=1', '--jobs=1'])).CAIRNLY_TEST_TIMEOUT_SCALE, undefined);
  assert.equal((await list(['--workers=1', '--jobs=1'], { CAIRNLY_TEST_TIMEOUT_SCALE: '5' })).CAIRNLY_TEST_TIMEOUT_SCALE, '5');
  // Every group whose tests boot a Runtime reads the same scale; others never see it.
  const all = JSON.parse((await exec(process.execPath, [runner, '--list', '--workers=2'], { env })).stdout);
  for (const name of ['python', 'api', 'storage', 'reconnect', 'reconnect-stall', 'process', 'installation']) {
    assert.equal(all[name].env.CAIRNLY_TEST_TIMEOUT_SCALE, '3', name);
  }
  for (const name of ['events', 'bindings', 'desktop', 'ssh']) {
    assert.equal(all[name].env.CAIRNLY_TEST_TIMEOUT_SCALE, undefined, name);
  }
});

test('group budget accepts CI override and rejects unbounded or invalid values', async () => {
  await exec(process.execPath, [runner, '--list', '--jobs=1']);
  await exec(process.execPath, [runner, '--list'], { env: { ...process.env, RUNTIME_TEST_JOBS: '8' } });
  for (const value of ['0', '65', 'auto', '1.5', '']) {
    await assert.rejects(exec(process.execPath, [runner, '--list', '--jobs=' + value]), error => {
      assert.match(error.stderr, /jobs must be an integer/);
      return error.code !== 0;
    });
  }
});

test('groups share the CPU budget, back-fill around a waiting group and stop on cancellation', async () => {
  const schedule = async (groups, jobs, { abortAfter } = {}) => {
    const controller = new AbortController();
    const events = [];
    let active = 0;
    let peak = 0;
    const releases = new Map();
    const done = runWithinBudget(groups, { jobs, cost: group => group.cost, signal: controller.signal,
      run: group => new Promise(resolve => {
        events.push(`start ${group.name}`);
        active += Math.min(jobs, group.cost);
        peak = Math.max(peak, active);
        releases.set(group.name, () => { active -= Math.min(jobs, group.cost); events.push(`end ${group.name}`); resolve(); });
      }) });
    // Finish groups one at a time, oldest first, until everything has run.
    for (let finished = 0; ; finished += 1) {
      await new Promise(resolve => setImmediate(resolve));
      if (finished === abortAfter) controller.abort();
      const [name, release] = releases.entries().next().value ?? [];
      if (!release) break;
      releases.delete(name);
      release();
    }
    await done;
    return { events, peak };
  };
  const groups = [{ name: 'long', cost: 1 }, { name: 'wide', cost: 4 }, { name: 'small', cost: 2 }, { name: 'tail', cost: 1 }];
  // `wide` cannot fit beside `long`, so `small` and `tail` start ahead of it.
  const budgeted = await schedule(groups, 4);
  assert.deepEqual(budgeted.events.slice(0, 3), ['start long', 'start small', 'start tail']);
  assert.ok(budgeted.peak <= 4);
  assert.equal(budgeted.events.filter(event => event.startsWith('start')).length, 4);
  // One job runs everything strictly in order; a group above budget still runs.
  const serial = await schedule(groups, 1);
  assert.deepEqual(serial.events, ['start long', 'end long', 'start wide', 'end wide',
    'start small', 'end small', 'start tail', 'end tail']);
  // Cancellation lets running groups finish but launches nothing new.
  const cancelled = await schedule(groups, 1, { abortAfter: 1 });
  assert.deepEqual(cancelled.events, ['start long', 'end long', 'start wide', 'end wide']);
});

test('worker budget accepts CI override and rejects unbounded or invalid values', async () => {
  const env = { ...process.env, RUNTIME_TEST_WORKERS: '4' };
  const suites = JSON.parse((await exec(process.execPath, [runner, '--list'], { env })).stdout);
  assert.ok(suites.bindings.args.includes('--test-concurrency=4'));
  const override = JSON.parse((await exec(process.execPath, [runner, '--list', '--workers=1'], { env })).stdout);
  assert.ok(override.bindings.args.includes('--test-concurrency=1'));
  for (const value of ['0', '-1', 'auto', '2.5', '']) {
    await assert.rejects(exec(process.execPath, [runner, '--list', '--workers=' + value]), error => {
      assert.match(error.stderr, /workers must be an integer/);
      return error.code !== 0;
    });
  }
});


test('real Python workers isolate default stores before collection and report failures', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-worker-contract-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const suites = JSON.parse((await exec(process.execPath, [runner, '--list', '--workers=2'])).stdout);
  // Use the runner's selected parallel flags with a tiny real pytest suite.
  const parallel = suites.events.args.slice(suites.events.args.indexOf('-n'));
  const source = `import json, os, time
from pathlib import Path
root = Path(os.environ["RUNTIME_TEST_ROOT"])
worker = os.environ["PYTEST_XDIST_WORKER"]
# Collection must already see private roots, before Runtime settings imports.
for key, leaf in [("CAIRNLY_HOME", "home"), ("CAIRNLY_RUNTIME_HOME", "runtime"), ("CAIRNLY_DATA_DIR", "data"), ("CAIRNLY_LOG_DIR", "logs"), ("CAIRNLY_RUNTIME_LOG_DIR", "runtime-logs")]:
    assert Path(os.environ[key]) == root / "workers" / worker / leaf

def test_parallel_store():
    data = Path(os.environ["CAIRNLY_DATA_DIR"])
    data.mkdir(parents=True, exist_ok=True)
    with (data / "owner").open("x") as f:
        f.write(worker)
    (root / (worker + ".json")).write_text(json.dumps({"pid": os.getpid(), "data": str(data)}))
    deadline = time.monotonic() + 15
    while len(list(root.glob("gw*.json"))) < 2:
        assert time.monotonic() < deadline, "workers did not overlap"
        time.sleep(0.02)
`;
  await writeFile(join(root, 'test_one.py'), source);
  await writeFile(join(root, 'test_two.py'), source);
  const env = { ...isolatedRuntimeTestEnvironment(root), RUNTIME_TEST_ROOT: root,
    PYTHONPATH: join(stack, 'scripts') };
  const junit = join(root, 'result.xml');
  const command = ['-m', 'pytest', '-vv', ...parallel, '--junitxml=' + junit, root];
  await exec(suites.events.command, command, { cwd: root, env, timeout: 60_000 })
    .catch(error => assert.fail(error.stdout + error.stderr));
  const records = await Promise.all(['gw0.json', 'gw1.json'].map(name => readFile(join(root, name), 'utf8').then(JSON.parse)));
  assert.notEqual(records[0].pid, records[1].pid);
  assert.notEqual(records[0].data, records[1].data);
  assert.match(await readFile(junit, 'utf8'), /failures="0"/);
  // A worker assertion must remain a failed CI run with a JUnit failure.
  await writeFile(join(root, 'test_failure.py'), 'def test_failure():\n    assert False, "deliberate worker failure"\n');
  await assert.rejects(exec(suites.events.command,
    ['-m', 'pytest', ...parallel, '--junitxml=' + junit, join(root, 'test_failure.py')],
    { cwd: root, env, timeout: 60_000 }), error => error.code === 1);
  assert.match(await readFile(junit, 'utf8'), /failures="1"/);
});

test('a pytest test that outlives the hang budget dumps its stack into the suite log', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-hang-dump-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const python = JSON.parse((await exec(process.execPath, [runner, '--group=events', '--list'])).stdout).events.command;
  await writeFile(join(root, 'test_slow.py'), 'import time\n\ndef test_waits_past_the_budget():\n    time.sleep(3)\n');
  const reports = join(root, 'reports');
  const [result] = await runSuites([['hang-dump', { command: python, cwd: root, junit: 'pytest', isolate: false, env: {},
    args: ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', '-o', 'addopts=', 'test_slow.py'] }]],
  { jobs: 1, reports, summary: 'summary.json', hangDumpSeconds: 1 });
  assert.equal(result.passed, true, 'the dump reports; it does not fail the test');
  const log = await readFile(join(reports, 'hang-dump.log'), 'utf8');
  assert.match(log, /Timeout \(0:00:01\)!/);
  assert.match(log, /test_slow\.py", line 4 in test_waits_past_the_budget/);
});


test('shared transcript limits and cancellation regressions are selected by root CI', async () => {
  const files = [
    'tests/test_text_search.py',
    'tests/harness/capabilities/test_transcript_search.py',
    'tests/harness/capabilities/test_transcript_limits.py',
    'tests/harness/capabilities/test_transcript_reference_limits.py',
    'tests/harness/capabilities/test_transcript_work.py',
    'tests/integration/test_transcript_retrieval_e2e.py',
  ];
  const suites = JSON.parse((await exec(process.execPath, [runner, '--list'])).stdout);
  for (const file of files) {
    const owners = Object.entries(suites).filter(([, suite]) =>
      suite.cwd === join(stack, 'apps', 'runtime') && suite.args.includes(file));
    assert.equal(owners.length, 1, `${file} must have exactly one Runtime suite`);
  }
  const ci = (await ciList()).suites;
  assert.deepEqual(ci.retrieval?.args, suites.retrieval?.args);
});
