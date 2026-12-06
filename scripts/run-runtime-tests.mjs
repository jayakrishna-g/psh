#!/usr/bin/env node
/** Isolated, report-producing runtime gates shared by local runs and CI. */
import { existsSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeGroupOrder, runtimeSuites } from './runtime-test-suites.mjs';
import { assertTestFilesExist, runSuites, runnerOptions } from './test-suite-runner.mjs';

const stack = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runtime = join(stack, 'apps', 'runtime');
const options = runnerOptions();
const group = options.flag('group') ?? 'all';
const reports = resolve(options.reportDir ?? join(stack, 'artifacts', 'test-results', 'runtime'));
const python = process.env.RUNTIME_TEST_PYTHON ?? join(runtime, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const suites = await runtimeSuites({ stack, python, workers: options.workers, timeoutScale: options.timeoutScale, reports });
if (group !== 'all' && !Object.hasOwn(suites, group)) throw new Error(`Unknown test group: ${group}`);
const selected = Object.entries(suites).filter(([name]) => group === 'all' || name === group);
assertTestFilesExist(selected);
if (options.list) {
  console.log(JSON.stringify(Object.fromEntries(selected), null, 2));
} else {
  if (selected.some(([name]) => name === 'ssh') && process.env.CAIRNLY_RUN_SSH_E2E === '1') {
    for (const key of ['CAIRNLY_SSH_E2E_TARGET', 'CAIRNLY_SSH_E2E_IDENTITY', 'CAIRNLY_SSH_E2E_REMOTE_PYTHON']) {
      if (!process.env[key]?.trim()) throw new Error(`Missing SSH test fixture: ${key}`);
    }
    if (!existsSync(resolve(process.env.CAIRNLY_SSH_E2E_IDENTITY))) throw new Error('Missing SSH test identity');
  }
  if (selected.some(([name]) => name === 'python')) {
    for (const key of ['CAIRNLY_TEST_LEGACY_PACKAGE', 'CAIRNLY_TEST_LEGACY_PYTHON', 'CAIRNLY_TEST_PRELEASE_PYTHON']) {
      if (process.env[key] && !existsSync(resolve(process.env[key]))) throw new Error(`Missing test fixture: ${key}`);
    }
  }
  const rank = name => (runtimeGroupOrder.includes(name) ? runtimeGroupOrder.indexOf(name) : runtimeGroupOrder.length);
  const results = await runSuites(selected.slice().sort(([a], [b]) => rank(a) - rank(b)), {
    jobs: options.jobs, reports, summary: `${group}-summary.json`,
    pythonPath: [runtime, join(stack, 'packages', 'cairnly-sdk'), join(stack, 'scripts')].join(delimiter) });
  if (results.some(result => !result.passed)) process.exitCode = 1;
}
