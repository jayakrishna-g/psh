import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { installLazyDependenciesUntilComplete } from '../../src/node-runtime/lifecycle/lazy-dependencies.js';
import {
  runtimeLazyDependencyConstraintsFile,
  type RuntimeLazyDependencyGroup,
} from '../../src/node-runtime/lifecycle/runtime-constraints.js';
import type { RuntimeCliAdapter } from '../../src/node-runtime/runtime-cli.js';

const GROUPS: RuntimeLazyDependencyGroup[] = ['document-tools'];

function fakeAdapter(invoke: RuntimeCliAdapter['invoke']): RuntimeCliAdapter {
  return { invoke } as unknown as RuntimeCliAdapter;
}

function readState(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

test('installLazyDependenciesUntilComplete persists each group in its own file under real concurrency', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-lazy-concurrency-'));
  const statePathFor = (group: RuntimeLazyDependencyGroup) => join(dir, `lazy-${group}.json`);
  const logPath = join(dir, 'lazy-install.ndjson');
  try {
    // Gate every install until all are in flight simultaneously — the
    // interleaving that a shared state file would lose updates on.
    let started = 0;
    let release!: () => void;
    const bothStarted = new Promise<void>((resolve) => { release = resolve; });
    const adapter = fakeAdapter(async () => {
      started += 1;
      if (started === GROUPS.length) release();
      await bothStarted;
      return { status: 0, stdout: '', stderr: '' };
    });

    await installLazyDependenciesUntilComplete({ adapter, statePathFor, logPath, groups: GROUPS });

    assert.equal(started, GROUPS.length, 'every group should install');
    for (const group of GROUPS) {
      const state = readState(statePathFor(group));
      assert.equal(state.schemaVersion, 1);
      assert.equal(state.group, group);
      assert.equal(state.status, 'ready', `${group} should be ready`);
      assert.match(String(state.constraintsHash), /^[a-f0-9]{64}$/);
      assert.equal(typeof state.lastSucceededAt, 'string');
    }

    const log = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    for (const group of GROUPS) {
      assert.ok(
        log.some((entry) => entry.group === group && entry.phase === 'installing'),
        `${group} installing logged`,
      );
      assert.ok(
        log.some((entry) => entry.group === group && entry.phase === 'ready'),
        `${group} ready logged`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installLazyDependenciesUntilComplete skips a group already ready for the same constraints hash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-lazy-skip-'));
  const group: RuntimeLazyDependencyGroup = 'document-tools';
  const statePathFor = () => join(dir, `lazy-${group}.json`);
  const logPath = join(dir, 'lazy-install.ndjson');
  try {
    const constraintsPath = runtimeLazyDependencyConstraintsFile(group);
    assert.ok(constraintsPath, 'document-tools constraints file should resolve');
    const constraintsHash = createHash('sha256').update(readFileSync(constraintsPath!)).digest('hex');
    writeFileSync(statePathFor(), `${JSON.stringify({
      schemaVersion: 1,
      group,
      status: 'ready',
      constraintsPath,
      constraintsHash,
      attempt: 1,
      lastAttemptAt: '2026-01-01T00:00:00.000Z',
      lastSucceededAt: '2026-01-01T00:00:00.000Z',
      lastError: null,
      nextRetryAt: null,
    }, null, 2)}\n`);

    let invoked = 0;
    const adapter = fakeAdapter(async () => {
      invoked += 1;
      return { status: 0, stdout: '', stderr: '' };
    });

    await installLazyDependenciesUntilComplete({ adapter, statePathFor: () => statePathFor(), logPath, groups: [group] });

    assert.equal(invoked, 0, 'already-ready group must not reinstall');
    const log = readFileSync(logPath, 'utf8');
    assert.match(log, /"phase":"skipped"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installLazyDependenciesUntilComplete marks exhausted foreground failures as failed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-lazy-failed-'));
  const group: RuntimeLazyDependencyGroup = 'document-tools';
  const statePathFor = () => join(dir, `lazy-${group}.json`);
  const logPath = join(dir, 'lazy-install.ndjson');
  try {
    let invoked = 0;
    const adapter = fakeAdapter(async () => {
      invoked += 1;
      return { status: 1, stdout: '', stderr: 'install boom' };
    });

    await assert.rejects(
      () => installLazyDependenciesUntilComplete({
        adapter,
        statePathFor: () => statePathFor(),
        logPath,
        groups: [group],
        retry: {
          maxFailures: 1,
          delaysMs: [0],
          jitterRatio: 0,
          random: () => 0,
        },
      }),
      /install boom/,
    );

    assert.equal(invoked, 1);
    const state = readState(statePathFor());
    assert.equal(state.status, 'failed');
    assert.equal(state.attempt, 1);
    assert.equal(state.lastError, 'install boom');

    const log = readFileSync(logPath, 'utf8');
    assert.match(log, /"phase":"retrying"/);
    assert.match(log, /"phase":"failed"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
