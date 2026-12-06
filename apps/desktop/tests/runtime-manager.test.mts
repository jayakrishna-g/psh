import assert from 'node:assert/strict';
import { mkdtemp, mkdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import {
  listRuntimeInstances,
  listRuntimeLogFiles,
  readRuntimeManagerLog,
} from '../src/main/services/runtime-manager.ts';
import { runtimeInstanceIdHashFromSegments } from 'cairnly-runtime-bindings/node';

const originalCairnlyHome = process.env.CAIRNLY_HOME;
const originalRuntimeHome = process.env.CAIRNLY_RUNTIME_HOME;
const originalFetch = globalThis.fetch;

afterEach(() => {
  if (originalCairnlyHome === undefined) {
    delete process.env.CAIRNLY_HOME;
  } else {
    process.env.CAIRNLY_HOME = originalCairnlyHome;
  }
  if (originalRuntimeHome === undefined) {
    delete process.env.CAIRNLY_RUNTIME_HOME;
  } else {
    process.env.CAIRNLY_RUNTIME_HOME = originalRuntimeHome;
  }
  globalThis.fetch = originalFetch;
});

test('listRuntimeInstances reports healthy runtime locks as active', async () => {
  const cairnlyHome = await mkdtemp(join(tmpdir(), 'cairnly-runtime-manager-'));
  const root = join(cairnlyHome, 'runtime');
  process.env.CAIRNLY_HOME = cairnlyHome;
  process.env.CAIRNLY_RUNTIME_HOME = root;
  const logId = runtimeInstanceIdHashFromSegments({
    runtimeVersion: '26.626.0-beta.17',
    platformKey: `${process.platform}-${process.arch}`,
    client: 'desktop',
    clientUid: 'client-default',
  });
  const instanceDir = join(root, 'instances', logId);
  const logsDir = join(cairnlyHome, 'logs', 'runtime', logId);
  await mkdir(instanceDir, { recursive: true });
  await mkdir(logsDir, { recursive: true });
  await mkdir(join(root, 'registry', 'instances'), { recursive: true });
  await writeFile(join(root, 'registry', 'instances', 'corrupt.json'), '{not-json');
  await writeFile(join(root, 'registry', 'instances', `${logId}.json`), JSON.stringify({
    schemaVersion: 1,
    instanceId: logId,
    runtimeVersion: '26.626.0-beta.17',
    client: 'desktop',
    scope: 'user-default',
    paths: {
      logDir: logsDir,
      instanceDir,
      lockPath: join(instanceDir, 'runtime.lock'),
      pyappDir: join(root, 'versions', '26.626.0-beta.17', 'pyapp', `${process.platform}-${process.arch}`, 'pyapp'),
    },
  }));
  await writeFile(
    join(instanceDir, 'runtime.lock'),
    JSON.stringify({
      pid: 1234,
      port: 54321,
      version: '26.626.0-beta.17',
      started_at: '2026-06-26T19:00:00.000Z',
      client_id: 'desktop',
      client_uid_hash: 'client-default',
      platform_key: `${process.platform}-${process.arch}`,
      runtime_instance_id: logId,
    }),
  );
  await writeFile(join(logsDir, 'runtime.log'), 'first\nsecond\n');
  await writeFile(join(logsDir, 'lazy-document-tools.json'), JSON.stringify({
    schemaVersion: 1,
    group: 'document-tools',
    status: 'ready',
    attempt: 1,
    lastSucceededAt: '2026-06-26T19:05:00.000Z',
    lastError: null,
  }));
  await writeFile(join(logsDir, 'lazy-install.ndjson'), '{"group":"document-tools","phase":"ready"}\n');
  // A feature's own log (the runtime's feature_log), with an earlier start's file.
  await writeFile(join(logsDir, 'mcp-pool.log'), '2026-10-12 16:18:46 [info     ] connected server=fs\n');
  await writeFile(join(logsDir, 'mcp-pool.2026-10-10_01-15-00.log'), 'earlier start\n');
  await writeFile(join(logsDir, 'onboarding.log'), 'the setup log\'s old name\n');

  globalThis.fetch = async (input) => {
    assert.equal(input instanceof Request ? input.url : String(input), 'http://127.0.0.1:54321/health');
    return new Response(JSON.stringify({
      ok: true,
      pid: 1234,
      version: '26.626.0-beta.17',
      uptime: 42,
    }), { status: 200 });
  };

  const overview = await listRuntimeInstances();

  assert.equal(overview.runtimeHome, root);
  assert.equal(overview.activeCount, 1);
  assert.equal(overview.instances.length, 1);
  assert.equal(overview.instances[0].status, 'running');
  assert.equal(overview.instances[0].port, 54321);
  assert.equal(overview.instances[0].runtimeUrl, 'http://127.0.0.1:54321');
  assert.equal(overview.instances[0].logsDir, logsDir);
  assert.equal(overview.instances[0].runtimeLogPath, join(logsDir, 'runtime.log'));
  assert.equal(overview.instances[0].serverLogPath, join(logsDir, 'server.log'));
  assert.equal(overview.instances[0].accessLogPath, join(logsDir, 'access.log'));
  assert.deepEqual(
    overview.instances[0].logs.map((log) => [log.kind, log.fileName, log.exists, log.perStart]),
    [
      ['runtime', 'runtime.log', true, true],
      ['onboarding', 'onboarding.log', true, false],
      ['server', 'server.log', false, true],
      ['access', 'access.log', false, true],
      ['lazy', 'lazy-install.ndjson', true, false],
      [null, 'mcp-pool.log', true, true],
    ],
  );

  const log = await readRuntimeManagerLog(overview.instances[0].id, 'runtime.log');
  assert.equal(log.exists, true);
  assert.equal(log.text, 'first\nsecond\n');
  assert.equal(log.truncated, false);

  // Per-group lazy dependency status files are surfaced for debugging.
  assert.deepEqual(
    overview.instances[0].lazyDependencies.map((dep) => [dep.group, dep.status, dep.exists]),
    [['document-tools', 'ready', true]],
  );
  // The dedicated lazy-install log is readable via the runtime manager.
  const lazyLog = await readRuntimeManagerLog(overview.instances[0].id, 'lazy-install.ndjson');
  assert.equal(lazyLog.exists, true);
  assert.match(lazyLog.text, /"group":"document-tools"/);

  // A feature's log reads like the runtime's own, earlier starts included.
  const id = overview.instances[0].id;
  assert.match((await readRuntimeManagerLog(id, 'mcp-pool.log')).text, /connected server=fs/);
  assert.deepEqual((await listRuntimeLogFiles(id, 'mcp-pool.log')).map((file) => [file.fileName, file.current]), [
    ['mcp-pool.log', true],
    ['mcp-pool.2026-10-10_01-15-00.log', false],
  ]);
  assert.match((await readRuntimeManagerLog(id, 'mcp-pool.log', 'mcp-pool.2026-10-10_01-15-00.log')).text, /earlier start/);
  await assert.rejects(readRuntimeManagerLog(id, 'mcp-pool.log', 'runtime.log'), /not a file of mcp-pool\.log/);
  // Only what the listing found can be read.
  await assert.rejects(readRuntimeManagerLog(id, '../../cairnly.db'), /not available/);
  await assert.rejects(readRuntimeManagerLog(id, 'lazy-document-tools.json'), /not available/);
});

test('listRuntimeInstances uses registry records before folder scanning', async () => {
  const cairnlyHome = await mkdtemp(join(tmpdir(), 'cairnly-runtime-manager-'));
  const root = join(cairnlyHome, 'runtime');
  process.env.CAIRNLY_HOME = cairnlyHome;
  process.env.CAIRNLY_RUNTIME_HOME = root;
  const instanceDir = join(root, 'registry-backed', 'desktop');
  const logsDir = join(cairnlyHome, 'logs', 'runtime', 'registry-record');
  const lockPath = join(instanceDir, 'runtime.lock');
  await mkdir(instanceDir, { recursive: true });
  await mkdir(logsDir, { recursive: true });
  await mkdir(join(root, 'registry', 'instances'), { recursive: true });
  await writeFile(lockPath, JSON.stringify({
    pid: 4321,
    port: 54322,
    version: '26.626.0-beta.17',
  }));
  await writeFile(join(logsDir, 'runtime.log'), 'registry log\n');
  await writeFile(join(root, 'registry', 'instances', 'registry-record.json'), JSON.stringify({
    schemaVersion: 1,
    instanceId: 'registry-record',
    runtimeVersion: '26.626.0-beta.17',
    client: 'desktop',
    scope: 'user-default',
    paths: {
      logDir: logsDir,
      instanceDir,
      lockPath,
      pyappDir: join(root, 'versions', '26.626.0-beta.17', 'pyapp', `${process.platform}-${process.arch}`, 'pyapp'),
    },
  }));

  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    pid: 4321,
    version: '26.626.0-beta.17',
  }), { status: 200 });

  const overview = await listRuntimeInstances();

  assert.equal(overview.instances.length, 1);
  assert.equal(overview.instances[0].id, 'registry-record');
  assert.equal(overview.instances[0].dir, instanceDir);
  assert.equal(overview.instances[0].runtimeLogPath, join(logsDir, 'runtime.log'));
});

test('listRuntimeInstances still reads legacy flat registry records', async () => {
  const cairnlyHome = await mkdtemp(join(tmpdir(), 'cairnly-runtime-manager-'));
  const root = join(cairnlyHome, 'runtime');
  process.env.CAIRNLY_HOME = cairnlyHome;
  process.env.CAIRNLY_RUNTIME_HOME = root;
  const instanceDir = join(root, 'legacy-registry-backed', 'desktop');
  const logsDir = join(cairnlyHome, 'logs', 'runtime', 'legacy-registry-record');
  const lockPath = join(instanceDir, 'runtime.lock');
  await mkdir(instanceDir, { recursive: true });
  await mkdir(logsDir, { recursive: true });
  await mkdir(join(root, 'registry'), { recursive: true });
  await writeFile(lockPath, JSON.stringify({
    pid: 4322,
    port: 54323,
    version: '26.626.0-beta.17',
  }));
  await writeFile(join(logsDir, 'runtime.log'), 'legacy registry log\n');
  await writeFile(join(root, 'registry', 'legacy-registry-record.json'), JSON.stringify({
    schemaVersion: 1,
    instanceId: 'legacy-registry-record',
    runtimeVersion: '26.626.0-beta.17',
    client: 'desktop',
    scope: 'user-default',
    paths: {
      logDir: logsDir,
      instanceDir,
      lockPath,
      pyappDir: join(root, 'versions', '26.626.0-beta.17', 'pyapp', `${process.platform}-${process.arch}`, 'pyapp'),
    },
  }));

  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    pid: 4322,
    version: '26.626.0-beta.17',
  }), { status: 200 });

  const overview = await listRuntimeInstances();

  assert.equal(overview.instances.length, 1);
  assert.equal(overview.instances[0].id, 'legacy-registry-record');
  assert.equal(overview.instances[0].runtimeLogPath, join(logsDir, 'runtime.log'));
});

test('readRuntimeManagerLog falls back to legacy root runtime log', async () => {
  const cairnlyHome = await mkdtemp(join(tmpdir(), 'cairnly-runtime-manager-'));
  const root = join(cairnlyHome, 'runtime');
  process.env.CAIRNLY_HOME = cairnlyHome;
  process.env.CAIRNLY_RUNTIME_HOME = root;
  const instanceDir = join(root, 'runtime-instances', '26.626.0-beta.17', 'desktop', 'user-default');
  await mkdir(instanceDir, { recursive: true });
  await writeFile(join(instanceDir, 'runtime.log'), 'legacy\n');

  const overview = await listRuntimeInstances();

  assert.equal(overview.instances.length, 1);
  assert.equal(overview.instances[0].status, 'stopped');
  assert.equal(overview.instances[0].runtimeLogPath, join(instanceDir, 'runtime.log'));

  const log = await readRuntimeManagerLog(overview.instances[0].id, 'runtime.log');
  assert.equal(log.exists, true);
  assert.equal(log.path, join(instanceDir, 'runtime.log'));
  assert.equal(log.text, 'legacy\n');
});

test('a runtime log lists and reads the files of earlier starts', async () => {
  const cairnlyHome = await mkdtemp(join(tmpdir(), 'cairnly-runtime-manager-'));
  const root = join(cairnlyHome, 'runtime');
  process.env.CAIRNLY_HOME = cairnlyHome;
  process.env.CAIRNLY_RUNTIME_HOME = root;
  const instanceDir = join(root, 'runtime-instances', '26.1009.2', 'desktop', 'user-default');
  await mkdir(instanceDir, { recursive: true });
  await writeFile(join(instanceDir, 'runtime.log'), '2026-10-10 03:38:06 [info     ] Runtime starting               version=26.1009.2 scope=default\n');
  await writeFile(join(instanceDir, 'runtime.2026-10-10_01-15-00.log'), '2026-10-10 01:15:00 [info     ] Runtime starting               version=26.1009.1\nearlier\n');
  await writeFile(join(instanceDir, 'runtime.log.1'), 'from before logs were kept per start\n');
  const before = new Date(2026, 8, 15, 19, 12, 0);
  await utimes(join(instanceDir, 'runtime.log.1'), before, before);
  await writeFile(join(instanceDir, 'server.2026-10-10_01-15-00.log'), 'server\n');

  const [instance] = (await listRuntimeInstances()).instances;
  const files = await listRuntimeLogFiles(instance.id, 'runtime.log');

  assert.deepEqual(files.map((file) => [file.fileName, file.current, file.startsLaunch, file.version]), [
    ['runtime.log', true, true, '26.1009.2'],
    ['runtime.2026-10-10_01-15-00.log', false, true, '26.1009.1'],
    ['runtime.log.1', false, false, null],
  ]);
  assert.deepEqual(await listRuntimeLogFiles(instance.id, 'lazy-install.ndjson'), []);

  const earlier = await readRuntimeManagerLog(instance.id, 'runtime.log', 'runtime.2026-10-10_01-15-00.log');
  assert.match(earlier.text, /earlier/);
  await assert.rejects(readRuntimeManagerLog(instance.id, 'runtime.log', 'server.2026-10-10_01-15-00.log'), /not a file of runtime\.log/);
  await assert.rejects(readRuntimeManagerLog(instance.id, 'runtime.log', '../../cairnly.db'), /not a file of runtime\.log/);
});

test('listRuntimeInstances treats mismatched health pid as stale', async () => {
  const cairnlyHome = await mkdtemp(join(tmpdir(), 'cairnly-runtime-manager-'));
  const root = join(cairnlyHome, 'runtime');
  process.env.CAIRNLY_HOME = cairnlyHome;
  process.env.CAIRNLY_RUNTIME_HOME = root;
  const instanceDir = join(root, 'runtime-instances', '26.626.0-beta.17', 'desktop', 'user-default');
  await mkdir(instanceDir, { recursive: true });
  await writeFile(
    join(instanceDir, 'runtime.lock'),
    JSON.stringify({
      pid: 1234,
      port: 54321,
      version: '26.626.0-beta.17',
    }),
  );

  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    pid: 9999,
    version: '26.626.0-beta.17',
    uptime: 12,
  }), { status: 200 });

  const overview = await listRuntimeInstances();

  assert.equal(overview.activeCount, 0);
  assert.equal(overview.instances.length, 1);
  assert.equal(overview.instances[0].status, 'stale');
  assert.match(overview.instances[0].error ?? '', /does not match lock pid/);
});
