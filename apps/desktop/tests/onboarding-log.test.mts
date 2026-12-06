import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  onboardingLogPath,
  writeOnboardingLog,
} from '../src/main/services/onboarding/log.ts';

test('writeOnboardingLog never leaks detail normalization failures', async () => {
  const detail: Record<string, unknown> = {};
  Object.defineProperty(detail, 'broken', {
    enumerable: true,
    get() {
      throw new Error('detail getter failed');
    },
  });

  let pending: Promise<void> | undefined;
  assert.doesNotThrow(() => {
    pending = writeOnboardingLog('warn', 'test.invalid-detail', detail);
  });
  await assert.doesNotReject(pending!);
});

test('writeOnboardingLog writes JSON lines to setup.ndjson in runtime log dir', async () => {
  const previousCairnlyHome = process.env.CAIRNLY_HOME;
  const previousRuntimeHome = process.env.CAIRNLY_RUNTIME_HOME;
  const previousLogDir = process.env.CAIRNLY_LOG_DIR;
  const previousRuntimeLogDir = process.env.CAIRNLY_RUNTIME_LOG_DIR;
  const previousClientVersion = process.env.CAIRNLY_CLIENT_VERSION;
  const previousRequiredRuntimeVersion = process.env.CAIRNLY_REQUIRED_RUNTIME_VERSION;
  const cairnlyHome = await mkdtemp(join(tmpdir(), 'cairnly-onboarding-log-'));
  const runtimeHome = join(cairnlyHome, 'runtime');
  process.env.CAIRNLY_HOME = cairnlyHome;
  process.env.CAIRNLY_RUNTIME_HOME = runtimeHome;
  delete process.env.CAIRNLY_LOG_DIR;
  delete process.env.CAIRNLY_RUNTIME_LOG_DIR;
  process.env.CAIRNLY_CLIENT_VERSION = '1.2.3';
  process.env.CAIRNLY_REQUIRED_RUNTIME_VERSION = '1.2.4';

  try {
    const circular: Record<string, unknown> = { label: 'root' };
    circular.self = circular;
    const error = Object.assign(new Error('boom'), { code: 'E_TEST' }) as Error & {
      code: string;
      self?: unknown;
    };
    error.self = error;

    await writeOnboardingLog('info', 'test.event', {
      error,
      circular,
      when: new Date('2026-01-02T03:04:05.000Z'),
      omitted: undefined,
    });

    assert.equal(
      onboardingLogPath(),
      join(cairnlyHome, 'logs', 'runtime', onboardingLogPath().split(/[\\/]/).at(-2)!, 'setup.ndjson'),
    );
    assert.match(onboardingLogPath(), /[/\\]logs[/\\]runtime[/\\][a-f0-9]{16}[/\\]setup\.ndjson$/);

    const lines = (await readFile(onboardingLogPath(), 'utf-8')).trim().split('\n');
    assert.equal(lines.length, 1);

    const entry = JSON.parse(lines[0]!) as {
      ts: string;
      level: string;
      event: string;
      detail: {
        error: { name: string; message: string; code: string; self: string };
        circular: { label: string; self: string };
        when: string;
        omitted?: unknown;
      };
    };

    assert.match(entry.ts, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(entry.level, 'info');
    assert.equal(entry.event, 'test.event');
    assert.equal(entry.detail.error.name, 'Error');
    assert.equal(entry.detail.error.message, 'boom');
    assert.equal(entry.detail.error.code, 'E_TEST');
    assert.equal(entry.detail.error.self, '[Circular]');
    assert.equal(entry.detail.circular.self, '[Circular]');
    assert.equal(entry.detail.when, '2026-01-02T03:04:05.000Z');
    assert.equal(Object.hasOwn(entry.detail, 'omitted'), false);
  } finally {
    if (previousCairnlyHome === undefined) {
      delete process.env.CAIRNLY_HOME;
    } else {
      process.env.CAIRNLY_HOME = previousCairnlyHome;
    }
    if (previousRuntimeHome === undefined) {
      delete process.env.CAIRNLY_RUNTIME_HOME;
    } else {
      process.env.CAIRNLY_RUNTIME_HOME = previousRuntimeHome;
    }
    if (previousLogDir === undefined) {
      delete process.env.CAIRNLY_LOG_DIR;
    } else {
      process.env.CAIRNLY_LOG_DIR = previousLogDir;
    }
    if (previousRuntimeLogDir === undefined) {
      delete process.env.CAIRNLY_RUNTIME_LOG_DIR;
    } else {
      process.env.CAIRNLY_RUNTIME_LOG_DIR = previousRuntimeLogDir;
    }
    if (previousClientVersion === undefined) {
      delete process.env.CAIRNLY_CLIENT_VERSION;
    } else {
      process.env.CAIRNLY_CLIENT_VERSION = previousClientVersion;
    }
    if (previousRequiredRuntimeVersion === undefined) {
      delete process.env.CAIRNLY_REQUIRED_RUNTIME_VERSION;
    } else {
      process.env.CAIRNLY_REQUIRED_RUNTIME_VERSION = previousRequiredRuntimeVersion;
    }
    await rm(cairnlyHome, { recursive: true, force: true });
  }
});
