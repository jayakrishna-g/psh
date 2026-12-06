/** Run test suites as bounded, report-producing processes under a shared CPU budget. */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runTestProcess } from './runtime-test-process.mjs';
import { runWithinBudget } from './runtime-test-scheduler.mjs';
import { isolatedRuntimeTestEnvironment } from './runtime-test-environment.mjs';

// A CI container can report every host CPU while a cgroup quota caps the job.
function cgroupCpus() {
  try {
    const [quota, period] = readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(/\s+/);
    if (quota !== 'max') return Number(quota) / Number(period);
  } catch {}
  try {
    const quota = Number(readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us', 'utf8'));
    const period = Number(readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us', 'utf8'));
    if (quota > 0 && period > 0) return quota / period;
  } catch {}
  return Infinity;
}

/** Options shared by the test runners; flags win over their environment variables. */
export function runnerOptions(argv = process.argv, env = process.env) {
  const flag = name => argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const workerValue = flag('workers') ?? env.RUNTIME_TEST_WORKERS ?? '4';
  if (!/^[1-9]\d*$/.test(workerValue) || Number(workerValue) > 32) {
    throw new Error('workers must be an integer from 1 to 32');
  }
  const workers = Number(workerValue);
  // CPU budget shared by suites running at the same time: a suite costs its
  // worker count (1 when serial). `--jobs=1` runs one suite at a time.
  const jobsValue = flag('jobs') ?? env.RUNTIME_TEST_JOBS
    ?? String(Math.max(1, Math.floor(Math.min(availableParallelism(), cgroupCpus()))));
  if (!/^[1-9]\d*$/.test(jobsValue) || Number(jobsValue) > 64) {
    throw new Error('jobs must be an integer from 1 to 64');
  }
  const jobs = Number(jobsValue);
  // Tests that boot real daemons wait on fixed wall-clock deadlines. Competing
  // workers and suites slow each server import, so parallel runs stretch those
  // waits (never shorten them); an explicit value always wins.
  const timeoutScale = env.CAIRNLY_TEST_TIMEOUT_SCALE ?? (workers > 1 || jobs > 1 ? '3' : undefined);
  return { workers, jobs, timeoutScale, list: argv.includes('--list'), reportDir: flag('report-dir'), flag };
}

/**
 * A pytest test running this long dumps every thread's stack into its suite's
 * log (pytest's built-in faulthandler_timeout; the test keeps running). A suite
 * killed at its deadline then shows where each stuck test was waiting.
 */
export const HANG_DUMP_SECONDS = 300;

/** A suite costs its worker count: xdist `-n`, or Node's `--test-concurrency`. */
export function workerCount(suite) {
  if (suite.args.includes('-n')) return Number(suite.args[suite.args.indexOf('-n') + 1]);
  return Number(suite.args.find(arg => arg.startsWith('--test-concurrency='))?.slice(19) ?? 1);
}

/** Fail before launching anything when a named test file does not exist. */
export function assertTestFilesExist(entries) {
  for (const [, suite] of entries) {
    for (const arg of suite.args.filter(arg => /\.(?:test\.(?:ts|mts|cjs|mjs)|py)$/.test(arg))) {
      if (!existsSync(resolve(suite.cwd, arg))) throw new Error(`Missing test: ${arg}`);
    }
  }
}

/**
 * Runs `entries` ([name, suite] pairs, already in start order) within `jobs`
 * CPUs and returns one result per suite. A suite is
 * `{ command, cwd, args, env, junit, isolate, cost, timeoutMs, okExitCodes }`:
 * `junit` is 'pytest', 'node' or 'flag' (a wrapper taking `--junitxml=`);
 * isolated suites (the default) never inherit a live Runtime's storage,
 * credentials or launcher and get `pythonPath` as PYTHONPATH. Every pytest
 * process a suite starts, wrappers included, dumps hung tests' stacks after
 * `hangDumpSeconds`.
 */
export async function runSuites(entries, { jobs, reports, summary, pythonPath, label = 'Runtime CI',
  hangDumpSeconds = HANG_DUMP_SECONDS }) {
  await mkdir(reports, { recursive: true });
  const results = [];
  const cancellation = new AbortController();
  const cancel = () => cancellation.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  // Interleaved output from concurrent suites is unreadable; print each
  // suite's complete log when it finishes instead.
  const live = entries.length === 1 || jobs === 1;
  const running = new Map();
  const heartbeat = live ? undefined : setInterval(() => console.log(`${label}: running ${[...running]
    .map(([name, started]) => `${name} (${Math.round((Date.now() - started) / 1000)}s)`).join(', ')}`), 60_000);
  heartbeat?.unref();
  await runWithinBudget(entries, { jobs, cost: ([, suite]) => suite.cost ?? workerCount(suite),
    signal: cancellation.signal, run: async ([name, suite]) => {
      const started = Date.now();
      running.set(name, started);
      // A runner fault in one suite must not orphan the others still running.
      try {
        await runSuite(name, suite, started);
      } catch (error) {
        console.error(`${label}: ${name} could not run: ${error.stack ?? error}`);
        results.push({ group: name, exitCode: 1, reason: 'runner-error', passed: false, durationMs: Date.now() - started });
      } finally {
        running.delete(name);
      }
    } });
  clearInterval(heartbeat);
  process.removeListener('SIGINT', cancel);
  process.removeListener('SIGTERM', cancel);
  return results;

  async function runSuite(name, suite, started) {
    const file = name.replaceAll(':', '-');
    const root = await mkdtemp(join(tmpdir(), `cairnly-ci-${file}-`));
    const env = suite.isolate === false ? { ...process.env } : {
      ...isolatedRuntimeTestEnvironment(root, process.env), PYTHONPATH: pythonPath,
    };
    Object.assign(env, { RUNTIME_TEST_ROOT: root }, suite.env);
    env.PYTEST_ADDOPTS = [env.PYTEST_ADDOPTS, `-o faulthandler_timeout=${hangDumpSeconds}`].filter(Boolean).join(' ');
    const args = [...suite.args];
    const xml = join(reports, `${file}.xml`);
    if (suite.junit === 'pytest') args.push(`--junitxml=${xml}`, '--basetemp', join(root, 'pytest'));
    else if (suite.junit === 'flag') args.push(`--junitxml=${xml}`);
    else if (suite.junit === 'node') args.splice(args.indexOf('--test') + 1, 0, '--test-reporter=spec',
      '--test-reporter=junit', '--test-reporter-destination=stdout', `--test-reporter-destination=${xml}`);
    const heading = `\n${label}: ${name} (${process.platform}-${process.arch}); reports: ${reports}`;
    console.log(live ? heading : `${label}: started ${name}`);
    const logPath = join(reports, `${file}.log`);
    // Suites whose own deadlines stretch get a proportionally longer guard.
    const result = await runTestProcess({ command: suite.command, args, cwd: suite.cwd, env, logPath, output: live,
      timeoutMs: (suite.timeoutMs ?? 10 * 60_000) * Number(suite.env.CAIRNLY_TEST_TIMEOUT_SCALE ?? 1),
      signal: cancellation.signal });
    const passed = (suite.okExitCodes ?? [0]).includes(result.exitCode);
    // Retain failed and interrupted suites' isolated state for investigation.
    if (passed) await rm(root, { recursive: true, force: true });
    const durationMs = Date.now() - started;
    if (!live) {
      console.log(heading);
      process.stdout.write(await readFile(logPath, 'utf8'));
      console.log(`${label}: ${name} ${passed ? 'passed' : `failed (${result.reason}, exit ${result.exitCode})`} in ${Math.round(durationMs / 1000)}s`);
    }
    results.push({ group: name, command: suite.command, cwd: suite.cwd, args,
      ...result, passed, durationMs, ...(passed ? {} : { diagnosticRoot: root }) });
    await writeFile(join(reports, summary), JSON.stringify(results, null, 2));
  }
}
