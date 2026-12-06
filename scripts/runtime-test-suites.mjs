/** The isolated Runtime test groups: their selection, workers and deadlines. */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { workerCount } from './test-suite-runner.mjs';

/** The longest groups start first so the short ones fill in around them. */
export const runtimeGroupOrder = ['python', 'reconnect', 'reconnect-stall', 'process', 'installation'];

export async function runtimeSuites({ stack, python, workers, timeoutScale, reports, env = process.env }) {
  const runtime = join(stack, 'apps', 'runtime');
  const bindings = (await readdir(join(stack, 'packages/runtime-bindings/tests/node-runtime')))
    .filter(name => name.endsWith('.test.ts') && !['runtime-cli-process-e2e.test.ts', 'runtime-installation-userflows-e2e.test.ts'].includes(name))
    .sort().map(name => `packages/runtime-bindings/tests/node-runtime/${name}`);
  const desktopSsh = (await readdir(join(stack, 'apps/desktop/tests')))
    .filter(name => /^ssh-.*\.test\.mts$/.test(name)).sort();
  const desktop = [
    'onboarding.test.mts', 'onboarding-runtime-progress.test.mts',
    'onboarding-navigation.test.mts', 'onboarding-login-state.test.mts', 'onboarding-log.test.mts',
    'runtime-home.test.mts', 'runtime-launch-env.test.mts', 'runtime-home-isolation.test.mts',
    'runtime-manager.test.mts', 'runtime-target-routing.test.mts', 'gateway-compression-settings.test.mts',
    'remote-runtime-recovery.test.mts',
    'manager-navigation.test.mts', 'manager-refresh.test.mts', 'manager-chat-route.test.mts',
    'coordinator-progress-message.test.mts', 'coordinator-intro.test.mts',
    'coordinator-assignments.test.mts', 'manager-message-bubbles.test.mts', 'manager-quiet-turns.test.mts',
    'conversation-dates.test.mts', 'model-brand.test.mts',
    'chat-deep-link.test.mts', 'chat-link-actions.test.cjs',
    'chat-archive-cleanup.test.cjs', 'workspace-manager-persistence.test.cjs',
    'workspace-restore-navigation.test.cjs', 'experimental-features.test.cjs',
    'palette-index-search.test.mts',
    'remote-runtime-failure-copy.test.mts', 'remote-bootstrap.test.mts', ...desktopSsh,
    'goal-command.test.mts', 'run-goal-command.test.mts',
    'goal-pill-view.test.mts',
    'goal-slash-command.test.mts',
    'goal-localization.test.mts',
    'goal-transcript.test.mts',
    'runtime-startup-native.test.mts', 'runtime-artifact-native.test.mts',
    'desktop-diagnostics-payload.test.cjs',
  ].map(name => `tests/${name}`);
  const upstreamStall = 'real upstream TCP stall reaches the production 300-second deadline';
  const nativeStartup = env.CAIRNLY_RUN_STARTUP_E2E === '1';
  const suites = {
    runner: { command: process.execPath, cwd: stack, args: ['--test',
      'scripts/tests/runtime-test-process.test.mjs', 'scripts/tests/runtime-test-runner.test.mjs',
      'scripts/tests/ci-test-windows.test.mjs', 'scripts/tests/run-ci-tests.test.mjs'], env: {} },
    artifacts: { command: process.execPath, cwd: stack, args: ['--test',
      'scripts/tests/release-electron-mirror.test.mjs',
      'scripts/tests/runtime-smoke.test.mjs'], env: {} },
    python: { command: python, cwd: runtime, args: ['-m', 'pytest', '-vv', '--tb=short', '--durations=15',
      'tests/cli', 'tests/settings', 'tests/auth',
      'tests/runtime/test_startup_recovery_e2e.py', 'tests/runtime/test_owner_descriptor.py',
      'tests/runtime/test_daemon_control_e2e.py', 'tests/runtime/test_daemon_ownership_e2e.py',
      'tests/runtime/test_daemon_shutdown_faults_e2e.py', 'tests/runtime/test_storage_ownership.py',
      'tests/runtime/test_process_identity.py', 'tests/runtime/test_daemon_upgrade_e2e.py',
      'tests/runtime/test_ssh_upgrade_e2e.py', 'tests/runtime/test_legacy_discovery.py',
      'tests/runtime/test_stable_upgrade_e2e.py', 'tests/runtime/test_runtime_bundle.py',
      'tests/ssh/test_environment.py',
      'tests/workspace_templates/test_runtime_bundle.py', 'tests/persistence/test_migration_process_e2e.py',
      'tests/persistence/test_scope_migration_safety.py'],
      // These are explicit test fixtures, never storage/credentials of the host.
      env: Object.fromEntries(['CAIRNLY_TEST_LEGACY_PACKAGE', 'CAIRNLY_TEST_LEGACY_PYTHON', 'CAIRNLY_TEST_PRELEASE_PYTHON', 'CAIRNLY_TEST_DESKTOP_ENV']
        .filter(key => env[key]).map(key => [key, env[key]])) },
    api: { command: python, cwd: runtime, args: ['-m', 'pytest', '--import-mode=importlib', '-vv', '--tb=short', '--durations=15'], env: {} },
    storage: { command: python, cwd: runtime, args: ['-m', 'pytest', '-vv', '--tb=short', '--durations=15'], env: {} },
    events: { command: python, cwd: runtime, args: ['-m', 'pytest', '-vv', '--tb=short', '--durations=15'], env: {} },
    // Auto mode's own gates. These lived in tests/harness and tests/integration,
    // which the recursive discovery below buckets by domain and therefore never
    // picked up -- so the approval-resume regression test sat failing on master
    // without CI noticing. Named explicitly so it cannot happen again. Serial:
    // the approval cases share module-level pending state.
    'auto-mode': { command: python, cwd: runtime, args: ['-m', 'pytest', '-vv', '--tb=short', '--durations=15',
      'tests/harness/auto_review', 'tests/integration/test_approval_flow.py',
      'tests/integration/test_approval_unanswered.py',
      'tests/harness/capabilities/test_builder.py',
      'tests/harness/tools/test_ask_user_arg_shapes.py',
      'tests/harness/test_persist_scopes.py'], env: {} },
    // Goal mode's gates, named for the same reason as auto mode's above. The
    // recursive discovery below buckets `tests/` by domain, and `chat` is not
    // one of the domains it recognises -- the chat suites that do run in CI
    // are named one by one in the root Makefile instead. So a new test under
    // tests/chat/ runs nowhere unless it is listed, which is how this file's
    // whole suite sat unexecuted on its own branch.
    goal: { command: python, cwd: runtime, args: ['-m', 'pytest', '-vv', '--tb=short', '--durations=15',
      'tests/chat/test_goal_mode.py', 'tests/chat/test_goal_stream_lifecycle.py', 'tests/chat/test_goal_routes.py',
      'tests/chat/test_goal_stop_and_edit.py', 'tests/integration/test_goal_turns.py'], env: {} },
    // Shared saved-history retrieval is independent of any management feature.
    retrieval: { command: python, cwd: runtime, args: ['-m', 'pytest', '-vv', '--tb=short', '--durations=15',
      'tests/test_text_search.py', 'tests/harness/capabilities/test_transcript_search.py',
      'tests/harness/capabilities/test_transcript_limits.py',
      'tests/harness/capabilities/test_transcript_reference_limits.py',
      'tests/harness/capabilities/test_transcript_work.py',
      'tests/integration/test_transcript_retrieval_e2e.py'], env: {} },
    // Coordinator uses shared approval/model state. Keep its complete domain and
    // the Git boundaries it manages serial, including native Windows delegation.
    manager: { command: python, cwd: runtime, args: ['-m', 'pytest', '-vv', '--tb=short', '--durations=15',
      'tests/manager', 'tests/git/test_repository.py', 'tests/git/test_source_control.py',
      'tests/git/test_worktrees.py', 'tests/git/test_catalog.py', 'tests/git/test_metadata.py',
      'tests/integration/test_multi_turn.py'], env: {} },
    'sdk-events': { command: python, cwd: join(stack, 'packages', 'cairnly-sdk'), args: ['-m', 'pytest', '-vv', '--tb=short',
      'tests/test_socketio_stream_lock.py', 'tests/test_socketio_parallel_chats.py',
      'tests/test_stream_session.py', 'tests/test_event_translator_mcp_app.py',
      'tests/chat/test_event_translator.py', 'tests/mcp/test_describe_exception.py'], env: {} },
    streaming: { command: process.execPath, cwd: stack, args: ['--import', 'tsx', '--test',
      ...(await readdir(join(stack, 'packages/runtime-bindings/tests/streaming'))).sort()
        .filter(name => name.endsWith('.test.ts')).map(name => `packages/runtime-bindings/tests/streaming/${name}`)], env: {} },
    reconnect: { command: process.execPath, cwd: stack, args: ['--import', 'tsx', '--test',
      `--test-skip-pattern=${upstreamStall}`,
      'tests/chat-reconnect.integration.test.mts', 'tests/runtime-reconnect.integration.test.mts'],
      env: { CAIRNLY_TEST_PYTHON: python }, timeoutMs: 15 * 60_000 },
    // The real upstream stall sits idle for the production 300-second read
    // deadline. As its own group it overlaps the rest of reconnect instead of
    // adding five minutes after it.
    'reconnect-stall': { command: process.execPath, cwd: stack, args: ['--import', 'tsx', '--test',
      `--test-name-pattern=${upstreamStall}`, 'tests/runtime-reconnect.integration.test.mts'],
      env: { CAIRNLY_TEST_PYTHON: python } },
    ssh: { command: python, cwd: runtime, args: ['-m', 'pytest', '-vv', '--tb=short', '--durations=15',
      'tests/ssh/test_transport_e2e.py'],
      env: env.CAIRNLY_RUN_SSH_E2E === '1'
        ? Object.fromEntries(['CAIRNLY_RUN_SSH_E2E', 'CAIRNLY_SSH_E2E_TARGET', 'CAIRNLY_SSH_E2E_IDENTITY', 'CAIRNLY_SSH_E2E_REMOTE_PYTHON', 'CAIRNLY_SSH_E2E_PORT']
          .filter(key => env[key]).map(key => [key, env[key]])) : {} },
    bindings: { command: process.execPath, cwd: stack, args: ['--import', 'tsx', '--test', ...bindings], env: {} },
    process: { command: process.execPath, cwd: stack, args: ['--import', 'tsx', '--test',
      'tests/python-server.integration.test.mts',
      'packages/runtime-bindings/tests/node-runtime/runtime-cli-process-e2e.test.ts'], env: { CAIRNLY_RUN_RUNTIME_CLI_E2E: '1' } },
    installation: { command: process.execPath, cwd: stack, args: ['--import', 'tsx', '--test',
      'packages/runtime-bindings/tests/node-runtime/runtime-installation-userflows-e2e.test.ts'], env: { CAIRNLY_RUN_RUNTIME_CLI_E2E: '1' } },
    desktop: { command: process.execPath, cwd: join(stack, 'apps', 'desktop'), args: [
      ...(nativeStartup ? [] : ['--require', join(stack, 'scripts/node-electron-test-stub.cjs')]),
      '--import', 'tsx', '--test', ...desktop],
      env: nativeStartup ? { CAIRNLY_RUN_STARTUP_E2E: '1', CAIRNLY_STARTUP_EVIDENCE_DIR: join(reports, 'native-startup') } : {} },
  };
  // Keep future Runtime contract tests in CI without duplicating the slow
  // lifecycle cases or the real-network case already owned by the HTTP gate.
  const runtimeTestsOwnedElsewhere = new Set([
    ...suites.python.args, 'tests/runtime/test_daemon_network_e2e.py',
  ]);
  suites.api.args.push(...(await readdir(join(runtime, 'tests/runtime')))
    .filter(name => /^test_.*\.py$/.test(name)).sort()
    .map(name => `tests/runtime/${name}`)
    .filter(path => !runtimeTestsOwnedElsewhere.has(path)));
  suites.storage.args.push(...(await readdir(join(runtime, 'tests/persistence')))
    .filter(name => /^test_.*\.py$/.test(name)).sort()
    .map(name => `tests/persistence/${name}`)
    .filter(path => !suites.python.args.includes(path)));
  // API and event contracts also live beside their owning domains, outside
  // tests/runtime. Discover recursively so a new router/event suite cannot fall
  // out of root CI just because it was placed in its domain directory.
  const httpOwned = new Set(['tests/runtime/test_daemon_network_e2e.py',
    'tests/llm/test_retry_transport.py', 'tests/llm/test_llm_tls.py']);
  const alreadySelected = path => httpOwned.has(path) || path.startsWith('tests/network/')
    || Object.values(suites).some(suite => suite.cwd === runtime && suite.args.some(arg =>
      arg.startsWith('tests/') && (arg === path || path.startsWith(arg + '/'))));
  const apiDomains = new Set(['workspace', 'workspace_templates', 'filesystem', 'customization',
    'marketplace', 'profile', 'mr_hub', 'skills', 'mcp', 'scratchpad']);
  for (const relative of (await readdir(join(runtime, 'tests'), { recursive: true })).sort()) {
    const path = `tests/${relative.replaceAll('\\', '/')}`;
    if (!/(^|\/)test_[^/]+\.py$/.test(path) || alreadySelected(path)) continue;
    if (/migration|\/harness\/capabilities\/memory\/test_memory\.py$/.test(path)) {
      suites.storage.args.push(path);
    } else if (/^tests\/(event_bus|chatlifecycle)\/|^tests\/chat\/stream\/|events?|socket/.test(path)) {
      suites.events.args.push(path);
    } else if (apiDomains.has(path.split('/')[1]) || /test_.*(http|router|api|routes).*\.py$/.test(path)) {
      suites.api.args.push(path);
    }
  }
  // These groups' tests boot a real Runtime (or a process importing it) and wait
  // on wall-clock deadlines: runtime/tests/_deadlines.py and
  // runtime-bindings/tests/helpers/deadlines.ts read the scale.
  if (timeoutScale) {
    for (const name of ['python', 'api', 'storage', 'reconnect', 'reconnect-stall', 'process', 'installation']) {
      suites[name].env.CAIRNLY_TEST_TIMEOUT_SCALE = timeoutScale;
    }
  }
  // Serial Node groups whose every test boots a Runtime beside the client.
  const runtimeBooting = ['reconnect', 'reconnect-stall', 'process', 'installation'];
  // Keep stateful process/host scenarios serial. File scheduling preserves
  // module fixtures; each Python worker also gets independent default storage.
  // Lifecycle cases each own a temporary data/runtime tree, so they are spread
  // per test: two files hold most of the group's time (19 and 7 slow cases).
  for (const [name, suite] of Object.entries(suites)) {
    if (suite.command === python || suite.junit === 'pytest') {
      suite.junit = 'pytest';
      if (workers > 1 && ['api', 'storage', 'events', 'sdk-events'].includes(name)) {
        suite.args.push('-n', String(workers), '--dist=loadfile', '--max-worker-restart=0', '-p', 'runtime_test_workers');
      } else if (workers > 1 && name === 'python') {
        suite.args.push('-n', String(workers), '--dist=worksteal', '--max-worker-restart=0', '-p', 'runtime_test_workers');
      }
    } else {
      suite.junit = 'node';
      const serial = ['process', 'installation', 'reconnect', 'reconnect-stall'].includes(name)
        || (name === 'desktop' && nativeStartup);
      suite.args.splice(suite.args.indexOf('--test') + 1, 0, `--test-concurrency=${serial ? 1 : workers}`);
    }
    // A serial Node group whose tests boot a Runtime beside the client takes
    // two CPUs: the server import is the expensive part.
    suite.cost = Math.max(runtimeBooting.includes(name) ? 2 : 1, workerCount(suite));
  }
  // Reconnect includes two native heartbeat expiry cases; leave room for
  // serial setup/teardown on Windows. The five-minute stall fits in ten.
  suites.python.timeoutMs = 30 * 60_000;
  suites.ssh.timeoutMs = 30 * 60_000;
  suites.manager.timeoutMs = 30 * 60_000;
  return suites;
}
