#!/usr/bin/env node
/**
 * Every CI test suite, run from one place. Dependencies install once, up front
 * and in parallel -- pnpm from the configured registry, Python wheels from the
 * configured PyPI index -- then all suites (desktop gates, the SDK and the
 * Runtime groups) share one CPU budget. A plain run covers everything but the
 * `typecheck:*` suites, which CI's own typecheck task runs with
 * `--only=typecheck`, and the `cpu-engagement` profile, which takes minutes by
 * design and runs only when named (`--only=cpu-engagement`, as the nightly job
 * does); the Makefile's `test-*` targets run subsets with `--only`.
 *
 *   --only=a,b      suites by name; `http` selects `http` and every `http:*`
 *   --setup         also install npm dependencies and build the workspaces,
 *                   which a full run always does
 *   --skip-setup    install nothing
 *   --list          print the setup steps and suites without running them
 *   --workers, --jobs, --report-dir  as for run-runtime-tests.mjs
 */
import { readdir, readFile, mkdir } from 'node:fs/promises';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTestProcess } from './runtime-test-process.mjs';
import { runtimeGroupOrder, runtimeSuites } from './runtime-test-suites.mjs';
import { assertTestFilesExist, runSuites, runnerOptions, workerCount } from './test-suite-runner.mjs';

const stack = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runtime = join(stack, 'apps', 'runtime');
const desktop = join(stack, 'apps', 'desktop');
const sdk = join(stack, 'packages', 'cairnly-sdk');
const options = runnerOptions();
const { workers } = options;
const only = options.flag('only')?.split(',').filter(Boolean);
const reports = resolve(options.reportDir ?? join(stack, 'artifacts', 'test-results', 'ci'));
// Python wheels come from public PyPI unless CAIRNLY_CI_PYPI_MIRROR names a mirror.
const mirror = process.env.CAIRNLY_CI_PYPI_MIRROR ?? 'https://pypi.org/simple/';
// Playwright's `install` fetches its browser from its own CDN; an explicit
// PLAYWRIGHT_DOWNLOAD_HOST points it at a mirror instead.
const playwrightDownloadHost = process.env.PLAYWRIGHT_DOWNLOAD_HOST || null;
const bin = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';

// Python environments, each installed once. `--inexact` keeps packages a
// developer added locally, as the `uv run` calls this replaces did.
// The SDK's tests run in the Runtime's environment, which installs cairnly-sdk
// editable with every extra they need.
const environments = {
  runtime: { project: runtime, python: process.env.RUNTIME_TEST_PYTHON },
};
for (const environment of Object.values(environments)) {
  environment.python ??= join(environment.project, '.venv', bin);
  // `uv sync --frozen` downloads from the absolute URLs in uv.lock, whatever
  // index is configured. A lock still pinned to public PyPI is installed at
  // its exact versions and hashes from the mirror instead.
  const lock = await readFile(join(environment.project, 'uv.lock'), 'utf8');
  environment.publicPyPI = lock.includes('https://files.pythonhosted.org/');
}
const py = name => environments[name].python;

const pytest = (environment, cwd, args, extra = {}) => ({
  command: py(environment), cwd, args: ['-m', 'pytest', ...args], env: {}, junit: 'pytest', needs: [environment], ...extra });
const xdist = workers > 1 ? ['-n', String(workers), '--dist=loadfile', '--max-worker-restart=0', '-p', 'runtime_test_workers'] : [];
const nodeTest = (cwd, files, extra = {}) => ({ command: process.execPath, cwd,
  args: ['--import', 'tsx', '--test', `--test-concurrency=${workers}`, ...files], env: {}, junit: 'node', needs: ['node'],
  cost: Math.min(workers, files.length), ...extra });
const sorted = async (dir, pattern, prefix) => (await readdir(dir)).filter(name => pattern.test(name)).sort()
  .map(name => `${prefix}${name}`);
// `tsc --noEmit` on one TypeScript project, with the hoisted TypeScript. cli
// and vscode-extension import runtime-bindings' built declarations, which
// node:build produces.
const typecheck = (cwd, project, { root = stack, needs = ['node'] } = {}) => ({ command: process.execPath, cwd,
  args: [join(root, 'node_modules/typescript/bin/tsc'), '-p', project, '--noEmit', '--pretty', 'false'],
  env: {}, isolate: false, needs, cost: 1 });
// ty and ruff over the Runtime's Python, from its own environment (both are
// pinned in its dev group); pyproject.toml holds their configuration.
const runtimePython = (...args) => ({ command: py('runtime'), cwd: runtime, args: ['-m', ...args],
  env: {}, isolate: false, needs: ['runtime'], cost: 1 });

const suites = {
  // The desktop's own copy of cairnly_sdk (packages/cairnly-sdk). sdk-events in the
  // Runtime groups also runs the streaming cases; this covers the rest.
  sdk: pytest('runtime', sdk, ['-vv', 'tests'], { isolate: false }),
  'runtime-auth:desktop': nodeTest(desktop, ['tests/orchestrator-runtime-lifecycle.test.cjs', 'tests/desktop-stream-runtime-auth.test.mts']),
  'runtime-auth:smoke': { command: process.execPath, cwd: stack, args: ['--test', 'scripts/tests/runtime-auth.integration.test.mjs'],
    env: {}, junit: 'node', needs: ['node', 'runtime'] },
  'runtime-chat-admission:python': pytest('runtime', runtime, ['-vv', '--durations=10', ...xdist,
    'tests/integration/test_parallel_chat_admission.py', 'tests/integration/test_turn_admission_gate.py',
    'tests/integration/test_queued_attachments.py',
    'tests/integration/test_task_wakeup.py', 'tests/integration/test_steering.py', 'tests/integration/test_steer_admission.py',
    'tests/integration/test_steering_restart.py', 'tests/persistence/test_steering_queue_store.py',
    'tests/persistence/test_prompt_queue_store.py', 'tests/runtime/test_periodic_poke.py',
    'tests/chat/test_background_task_count.py', 'tests/chat/test_prompt_suggestions.py',
    'tests/runtime/test_stream_session_store.py',
    'tests/harness/capabilities/test_subagent_recovery.py', 'tests/harness/test_sandbox_roots.py']),
  'runtime-chat-admission:bindings': nodeTest(stack, ['packages/runtime-bindings/tests/streaming/task-monitor-steering.test.ts',
    'packages/runtime-bindings/tests/streaming/tasks.test.ts', 'packages/runtime-bindings/tests/streaming/structured.test.ts']),
  'runtime-chat-admission:desktop': nodeTest(desktop, ['tests/queued-prompts.test.mts', 'tests/task-wakeup.test.mts',
    'tests/execute-background-status.test.mts', 'tests/coalescer.test.mts', 'tests/turn-output.test.mts',
    'tests/approval-description.test.mts']),
  // The shell gate is also run natively on Windows, so it keeps its own wrapper.
  // Its parallel workers spawn real shells and Python children: waits read the scale.
  'runtime-shell': { command: py('runtime'), cwd: runtime, args: ['../../scripts/test-runtime-shell.py', `--workers=${workers}`],
    env: options.timeoutScale ? { CAIRNLY_TEST_TIMEOUT_SCALE: options.timeoutScale } : {}, junit: 'flag', needs: ['runtime'],
    cost: workers },
  // Kept independent of Electron's native CI prerequisites.
  // test_daemon_network_e2e boots a real daemon: its waits read the scale.
  'http:python': pytest('runtime', runtime, ['-vv', '--durations=10', 'tests/network', 'tests/runtime/test_daemon_network_e2e.py',
    'tests/llm/test_retry_transport.py', 'tests/llm/test_llm_tls.py'], {
    env: options.timeoutScale ? { CAIRNLY_TEST_TIMEOUT_SCALE: options.timeoutScale } : {} }),
  'http:node': nodeTest(stack, [...await sorted(join(stack, 'packages/runtime-bindings/tests/http'), /\.test\.ts$/, 'packages/runtime-bindings/tests/http/'),
    'packages/runtime-bindings/tests/node-runtime/toolchain.test.ts', 'packages/runtime-bindings/tests/node-runtime/toolchain-e2e.test.ts',
    'apps/desktop/tests/desktop-fetch.test.mts']),
  'runtime-request-recovery:python': pytest('runtime', runtime, ['-vv', '--durations=10', ...xdist,
    '-W', 'error::pytest.PytestUnhandledThreadExceptionWarning',
    'tests/test_gateway_llm.py', 'tests/llm/test_incognito_catalog_outage_http.py', 'tests/test_composer.py',
    'tests/llm/test_reasoning_history.py', 'tests/integration/test_reasoning_turn_e2e.py',
    'tests/chat/test_model_request_recovery.py', 'tests/chat/test_custom_provider_recovery.py', 'tests/chat/test_recovery_store.py',
    'tests/runtime/test_model_recovery_cleanup.py', 'tests/chat/test_recovery_coordinator.py', 'tests/chat/test_durable_model_request.py',
    'tests/chat/test_model_fallback.py', 'tests/chat/test_runtime_builder_thinking.py', 'tests/persistence/test_history_codec.py',
    'tests/persistence/test_message_store.py', 'tests/chat/test_chat_agent_retry_safety.py', 'tests/chat/test_chat_agent_compaction.py',
    'tests/chat/test_session_pause_controls.py', 'tests/chat/test_chat_agent_registry.py', 'tests/chat/test_chat_agent_state_machine.py',
    'tests/integration/test_pause_sagas.py', 'tests/integration/test_chat_agent_turn_handoff.py',
    'tests/integration/test_model_recovery_e2e.py', '../../packages/cairnly-sdk/tests/test_stream_session.py']),
  'runtime-request-recovery:node': nodeTest(stack, [
    ...await sorted(join(stack, 'packages/runtime-bindings/tests/streaming'), /\.test\.ts$/, 'packages/runtime-bindings/tests/streaming/'),
    'packages/runtime-bindings/tests/composer/llm-selection.test.ts', 'apps/desktop/tests/preferences-store.test.mts',
    'apps/desktop/tests/model-fallback-card.test.mts', 'apps/desktop/tests/model-recovery-feedback.test.mts']),
  // The Runtime's side of the LLM proxy wire format: gzip and delta request
  // encoding, retries and usage accounting. The proxy itself, and the tests
  // that start it against a real Runtime, live with the hosted services.
  'proxy-runtime-errors:runtime': pytest('runtime', runtime, ['-vv', '--durations=10', 'tests/llm/test_request_gzip.py',
    'tests/llm/test_request_delta.py', 'tests/llm/test_retry_transport.py', 'tests/harness/test_usage.py',
    'tests/chat/test_chat_agent_compaction.py', 'tests/persistence/test_chat_meta_store.py',
    '../../packages/cairnly-sdk/tests/test_ws_protocol_usage.py', '../../packages/cairnly-sdk/tests/test_compression.py',
    '../../packages/cairnly-sdk/tests/test_request_delta_codec.py', '../../packages/cairnly-sdk/tests/test_http_reuse.py'], {
    env: { PYTHONPATH: [runtime, sdk].join(delimiter) } }),
  // MR Hub's renderer logic: pure TypeScript over the shapes the runtime returns.
  'mr-hub:desktop': nodeTest(desktop, ['tests/mr-hub-pipeline-stages.test.mts', 'tests/mr-hub-review-surface.test.mts']),
  // Chat sharing: the runtime's transcript/upload path and the Desktop Share
  // control. The BFF side lives with the hosted services.
  'chat-share:python': pytest('runtime', runtime, ['-vv', 'tests/chat/test_chat_share.py']),
  'chat-share:desktop': nodeTest(desktop, ['tests/chat-share-ui.test.mts']),
  'artifacts:runtime': pytest('runtime', runtime, ['-vv', 'tests/persistence/test_artifact_store.py',
    'tests/scratchpad/test_artifact_annotations.py',
    ...await sorted(join(runtime, 'tests/harness/capabilities'), /^test_artifact.*\.py$/, 'tests/harness/capabilities/'),
    'tests/harness/capabilities/web/test_web_fetch.py', 'tests/network/test_download.py',
    'tests/runtime/test_runtime_bundle.py', 'tests/workspace_templates/test_runtime_bundle.py']),
  'artifacts:bindings': nodeTest(join(stack, 'packages', 'runtime-bindings'),
    await sorted(join(stack, 'packages/runtime-bindings/tests/artifact'), /\.test\.ts$/, 'tests/artifact/')),
  'artifacts:desktop': nodeTest(desktop, ['tests/artifacts-ui.test.mts', 'tests/artifacts-library.test.mts',
    'tests/artifact-render.test.mts', 'tests/desktop-mcp-app.test.mts']),
  // Live hosts stay opt-in (make test-ssh-live). These import `electron`
  // itself, which is why setup still fetches Electron's binary.
  'ssh:desktop': nodeTest(desktop, await sorted(join(desktop, 'tests'), /^ssh-.*\.test\.mts$/, 'tests/')),
  'renderer-bundle': nodeTest(desktop, ['tests/renderer-module-resolution.test.mts']),
  'bots-ui': nodeTest(desktop, ['tests/e2e/bots-completions.test.mts',
    'tests/e2e/composer-bots.test.mts'], {
    env: { CAIRNLY_BOTS_UI_ARTIFACT_DIR: join(reports, 'bots-ui') },
  }),
  'runtime-pyapp-source': nodeTest(stack, ['scripts/tests/runtime-pyapp-source.test.mjs']),
  // The TypeScript packages whose types are clean, and the Runtime's Python
  // (ty, plus ruff's lint and annotation rules). runtime-bindings checks its
  // tests too: tsx strips types, so `npm test` alone never does. Desktop is not
  // gated yet (its renderer has known errors). CI runs these in a typecheck
  // task of their own (make ci-typecheck), so a full run
  // leaves them out.
  'typecheck:runtime-bindings': typecheck(join(stack, 'packages', 'runtime-bindings'), 'tsconfig.test.json'),
  'typecheck:cli': typecheck(join(stack, 'apps', 'cli'), 'tsconfig.test.json'),
  'typecheck:vscode-extension': typecheck(join(stack, 'apps', 'vscode-extension'), 'tsconfig.json'),
  'typecheck:runtime-ty': runtimePython('ty', 'check'),
  // spikes/ are projects of their own, with their own ruff config. Excluded rather
  // than listing the Runtime's paths, which would claim its tests from runtime-rest.
  'typecheck:runtime-ruff': runtimePython('ruff', 'check', '--extend-exclude', 'spikes'),
  // No Runtime Python file over 1,000 lines; the ones that were stay within their recorded size.
  'typecheck:runtime-file-length': { ...runtimePython(), args: ['dev_utils/check_file_lengths.py'] },
  // The CPU-engagement profile: one long scripted conversation per harness
  // mode (plan vs skip-permissions) with the process CPU sampled on a fixed
  // grid. Minutes by design, so it can never sit inside a CI guard and is
  // collected only here. Serial by definition: one process, one conversation
  // under measurement. CAIRNLY_CPU_* knobs are forwarded because the isolated
  // suite environment does not inherit the caller's env, and a report run's
  // 600s budget / interval must reach the test or the run silently reports a
  // smoke instead of the asked-for window.
  'cpu-engagement': pytest('runtime', runtime, ['-vv', '-rP', '-m', 'cpu_engagement', 'tests/integration/test_cpu_engagement.py'], {
    // 2x10min conversations + setup margin.
    timeoutMs: 45 * 60_000, cost: 1, env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => key.startsWith('CAIRNLY_CPU_'))
      ),
      CAIRNLY_CPU_DURATION_SECONDS: process.env.CAIRNLY_CPU_DURATION_SECONDS ?? '600',
      CAIRNLY_CPU_SAMPLE_INTERVAL: process.env.CAIRNLY_CPU_SAMPLE_INTERVAL ?? '10',
      CAIRNLY_CPU_REPORT_DIR: join(reports, 'cpu-engagement'),
    } }),
};
// These ran straight from make on master, with no time limit at all. They get
// the longest guard the Runtime groups have, so a slow CI host fails nothing
// that master would have passed, while a real hang still ends with its stacks.
for (const suite of Object.values(suites)) suite.timeoutMs ??= 30 * 60_000;
for (const [name, suite] of Object.entries(await runtimeSuites({ stack, python: py('runtime'), workers,
  timeoutScale: options.timeoutScale, reports, env: process.env }))) {
  suites[name] = { ...suite, needs: suite.command === process.execPath ? ['node', 'runtime'] : ['runtime'] };
}
// Catch-alls: whatever the suites above leave out of desktop/tests,
// runtime/tests and scripts/tests runs here, so a new test file cannot sit
// outside CI. 37 tests
// that nothing ran had been failing on master unnoticed. A suite claims a file
// by naming it or a directory above it; runtime-shell's wrapper names its own.
const shellTests = [...(await readFile(join(stack, 'scripts/test-runtime-shell.py'), 'utf8'))
  .matchAll(/^\s+"(tests\/[^"]+\.py)",$/gm)].map(match => join(runtime, match[1]));
const claimed = [...shellTests, ...Object.values(suites).flatMap(suite => suite.args.map(arg => resolve(suite.cwd, arg)))];
const unclaimed = (root, paths) => paths.map(path => join(root, path))
  .filter(path => !claimed.some(owner => path === owner || path.startsWith(owner + sep)))
  .map(path => relative(root, path).replaceAll('\\', '/'));
// Run the way `npm test` does: .cjs as is, .mts through tsx. tests/e2e drives a
// built app and keeps its own targets.
const desktopUnit = unclaimed(desktop, (await readdir(join(desktop, 'tests'))).sort().map(name => `tests/${name}`));
const desktopCjs = desktopUnit.filter(path => path.endsWith('.test.cjs'));
suites['desktop-unit:cjs'] = nodeTest(desktop, desktopCjs, {
  args: ['--test', `--test-concurrency=${workers}`, ...desktopCjs], timeoutMs: 30 * 60_000 });
suites['desktop-unit:mts'] = nodeTest(desktop, desktopUnit.filter(path => path.endsWith('.test.mts')), { timeoutMs: 30 * 60_000 });
// The release tooling's own tests, which the runner and artifacts groups do
// not name: release.test.mjs had three failing unnoticed. Plain node, as they
// are plain .mjs.
const scriptsTests = unclaimed(stack, (await readdir(join(stack, 'scripts/tests'))).sort()
  .filter(name => name.endsWith('.test.mjs')).map(name => `scripts/tests/${name}`));
suites['scripts-rest'] = nodeTest(stack, scriptsTests, {
  args: ['--test', `--test-concurrency=${workers}`, ...scriptsTests], timeoutMs: 30 * 60_000 });
const runtimeTests = (await readdir(join(runtime, 'tests'), { recursive: true }))
  .map(path => `tests/${path.replaceAll('\\', '/')}`).filter(path => /(^|\/)test_[^/]+\.py$/.test(path)).sort();
// The API group's guard (10 minutes, times the scale): a normal run takes 3 to 9,
// and a worker stuck at session teardown once held CI for the 30-minute guard x3.
// The CPU-engagement profile (minutes, by design) is marker-excluded here: it is
// collected only by its own dedicated suite above.
suites['runtime-rest'] = pytest('runtime', runtime, ['-vv', '--durations=10', '-m', 'not cpu_engagement', ...xdist, ...unclaimed(runtime, runtimeTests)], {
  timeoutMs: 10 * 60_000, env: options.timeoutScale ? { CAIRNLY_TEST_TIMEOUT_SCALE: options.timeoutScale } : {} });
for (const suite of Object.values(suites)) suite.cost ??= workerCount(suite);

const selected = Object.entries(suites).filter(([name]) => (only
  ? only.some(wanted => name === wanted || name.startsWith(`${wanted}:`)) : !name.startsWith('typecheck:')));
// The CPU-engagement profile is minutes by design (2x10-minute conversations),
// so a full `make test` must never collect it; it runs only when named, as the
// nightly job does with `--only=cpu-engagement`. It stays in the suite table so
// its test file keeps an owner for the coverage invariant below.
if (!only) selected.splice(0, selected.length, ...selected.filter(([name]) => name !== 'cpu-engagement'));
for (const wanted of only ?? []) {
  if (!selected.some(([name]) => name === wanted || name.startsWith(`${wanted}:`))) throw new Error(`Unknown test suite: ${wanted}`);
}
assertTestFilesExist(selected);

// Setup: everything the selected suites need, in parallel where independent.
const installNode = !options.flag('only') || process.argv.includes('--setup');
const skipSetup = process.argv.includes('--skip-setup');
const neededEnvironments = [...new Set(selected.flatMap(([, suite]) => suite.needs ?? []))]
  .filter(name => Object.hasOwn(environments, name) && !(name === 'runtime' && process.env.RUNTIME_TEST_PYTHON));
const pythonSteps = name => {
  const { project, groups = [], extras = [], publicPyPI } = environments[name];
  const dependencyOptions = [...groups.flatMap(group => ['--group', group]), ...extras.flatMap(extra => ['--extra', extra])];
  if (!publicPyPI) {
    return [{ name: `python:${name}`, command: 'uv', cwd: project, attempts: 3,
      args: ['sync', '--frozen', '--inexact', ...dependencyOptions] }];
  }
  const requirements = join(reports, 'setup', `${name}-requirements.txt`);
  return [
    { name: `python:${name}:venv`, command: 'uv', cwd: project, args: ['venv', '--allow-existing', '.venv'] },
    { name: `python:${name}:export`, command: 'uv', cwd: project,
      args: ['export', '--frozen', '--no-header', ...dependencyOptions, '--output-file', requirements] },
    // The export is the lock's complete closure: install exactly that, without
    // re-resolving, as `uv sync --frozen` would.
    { name: `python:${name}:install`, command: 'uv', cwd: project, attempts: 3,
      args: ['pip', 'install', '--no-deps', '--python', environments[name].python, '--index-url', mirror, '--requirements', requirements] },
  ];
};
const nodeSteps = [
  // Install scripts are skipped, then Electron's binary is fetched on its own:
  // one package in the tree (@zerob13/nativekit) compiles a native addon
  // needing system libraries only the build containers have. Electron has no
  // install script since 42; `require('electron')` downloads the binary on
  // first use instead, and the SSH suites would all do that at once. Run in the
  // desktop workspace, which finds the bin wherever pnpm puts Electron.
  { name: 'node:install', command: 'pnpm', cwd: stack, args: ['install', '--frozen-lockfile', '--ignore-scripts'], attempts: 3 },
  { name: 'node:electron', command: 'pnpm', cwd: desktop, args: ['exec', 'install-electron'], attempts: 3 },
  { name: 'node:build', command: 'pnpm', cwd: stack, args: ['--filter', 'cairnly-runtime-bindings', 'run', 'build'] },
  ...(selected.some(([name]) => name === 'bots-ui') ? [{
    name: 'node:playwright-browser', command: process.execPath, cwd: stack, attempts: 3,
    // The pinned browser download can make steady progress for more than the
    // normal setup guard on CI's route to the Playwright CDN. Avoid restarting
    // that transfer at 20 minutes; failed/stalled installs remain bounded.
    timeoutMs: 45 * 60_000,
    args: [join(stack, 'node_modules/playwright/cli.js'), 'install',
      ...(process.platform === 'linux' ? ['--with-deps'] : []), '--only-shell', 'chromium'],
    ...(playwrightDownloadHost ? { env: { PLAYWRIGHT_DOWNLOAD_HOST: playwrightDownloadHost } } : {}),
  }] : []),
];
const setup = skipSetup ? [] : [
  ...neededEnvironments.map(name => ({ name: `python:${name}`, steps: pythonSteps(name) })),
  ...(selected.some(([, suite]) => suite.needs?.includes('redis')) ? [{
    name: 'redis', steps: [{ name: 'redis:install', command: 'bash', cwd: stack,
      args: ['scripts/install-ci-redis.sh'] }],
  }] : []),
  ...(installNode ? [{ name: 'node', steps: nodeSteps }] : []),
];

if (options.list) {
  console.log(JSON.stringify({ setup, suites: Object.fromEntries(selected) }, null, 2));
} else {
  await mkdir(join(reports, 'setup'), { recursive: true });
  // `uv` must manage each project's own .venv, never an activated or relocated one.
  const setupEnv = { ...process.env, LOAD_INFRA_ENV: '0' };
  delete setupEnv.UV_PROJECT_ENVIRONMENT;
  delete setupEnv.VIRTUAL_ENV;
  const failedSetup = new Set();
  await Promise.all(setup.map(async chain => {
    for (const step of chain.steps) {
      const started = Date.now();
      let result;
      for (let attempt = 1; attempt <= (step.attempts ?? 1); attempt += 1) {
        if (attempt > 1) await new Promise(resolve => setTimeout(resolve, (attempt - 1) * 10_000));
        result = await runTestProcess({ command: step.command, args: step.args, cwd: step.cwd,
          env: step.env ? { ...setupEnv, ...step.env } : setupEnv,
          logPath: join(reports, 'setup', `${step.name.replaceAll(':', '-')}.log`), output: false,
          timeoutMs: step.timeoutMs ?? 20 * 60_000 });
        if (result.exitCode === 0) break;
      }
      const seconds = Math.round((Date.now() - started) / 1000);
      console.log(`CI setup: ${step.name} ${result.exitCode === 0 ? 'done' : `FAILED (exit ${result.exitCode})`} in ${seconds}s`);
      if (result.exitCode !== 0) {
        process.stdout.write(await readFile(join(reports, 'setup', `${step.name.replaceAll(':', '-')}.log`), 'utf8'));
        failedSetup.add(chain.name.split(':').pop());
        return;
      }
    }
  }));
  const blocked = selected.filter(([, suite]) => (suite.needs ?? []).some(need => failedSetup.has(need)));
  for (const [name, suite] of blocked) console.log(`CI: ${name} not run: setup failed for ${suite.needs.filter(need => failedSetup.has(need)).join(', ')}`);
  // Long Runtime groups first, then the slowest desktop gates; the rest fill in.
  const order = [...runtimeGroupOrder, 'proxy-runtime-errors:runtime', 'runtime-chat-admission:python', 'runtime-shell',
    'runtime-request-recovery:python', 'runtime-rest', 'desktop-unit:cjs', 'http:python', 'runtime-auth:smoke'];
  const rank = name => (order.includes(name) ? order.indexOf(name) : order.length);
  const runnable = selected.filter(entry => !blocked.includes(entry)).sort(([a], [b]) => rank(a) - rank(b));
  const results = await runSuites(runnable, { jobs: options.jobs, reports, summary: 'ci-summary.json', label: 'CI',
    pythonPath: [runtime, sdk, join(stack, 'scripts')].join(delimiter) });
  console.log('\nCI summary:');
  for (const result of results.slice().sort((a, b) => a.group.localeCompare(b.group))) {
    console.log(`  ${result.passed ? 'pass' : 'FAIL'}  ${result.group.padEnd(34)} ${Math.round(result.durationMs / 1000)}s`);
  }
  for (const [name] of blocked) console.log(`  FAIL  ${name.padEnd(34)} setup failed`);
  if (blocked.length || results.some(result => !result.passed)) process.exitCode = 1;
}
