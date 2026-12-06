import assert from 'node:assert/strict';
import test from 'node:test';
import { windowsTestConfig, powershellCommand, finishRemoteTest } from '../ci-test-windows.mjs';

test('Windows CI defaults to four workers and all groups without embedded host credentials', () => {
  const config = windowsTestConfig({ CAIRNLY_CI_WINDOWS_TARGET: 'tester@windows-ci' });
  assert.equal(config.workers, 4);
  assert.deepEqual(config.groups, ['all']);
  assert.equal(config.node, 'node');
  assert.equal(config.target, 'tester@windows-ci');
  assert.throws(() => windowsTestConfig({}), /CAIRNLY_CI_WINDOWS_TARGET/);
});

test('invalid SSH targets and test selections fail before contacting a worker', () => {
  for (const target of ['-oProxyCommand=bad', 'user@host;whoami', 'user@host\nwhoami']) {
    assert.throws(() => windowsTestConfig({ CAIRNLY_CI_WINDOWS_TARGET: target }), /target/i);
  }
  for (const workers of ['0', '33', '4;whoami']) {
    assert.throws(() => windowsTestConfig({ CAIRNLY_CI_WINDOWS_TARGET: 'ci', RUNTIME_TEST_WORKERS: workers }), /workers/i);
  }
  assert.throws(() => windowsTestConfig({ CAIRNLY_CI_WINDOWS_TARGET: 'ci', CAIRNLY_CI_WINDOWS_GROUPS: 'api,,process' }), /groups/i);
  assert.throws(() => windowsTestConfig({ CAIRNLY_CI_WINDOWS_TARGET: 'ci', CAIRNLY_CI_WINDOWS_GROUPS: 'all,process' }), /groups/i);
});

test('PowerShell source crosses cmd and SSH as encoded data, preserving quotes and Unicode', () => {
  const source = `Write-Output 'C:\\a path\\用户'; Write-Output '"$()&'`;
  const command = powershellCommand(source);
  assert.match(command, /^powershell.exe -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
  assert.equal(Buffer.from(command.split(' ').at(-1), 'base64').toString('utf16le'), source);
});

test('failing native tests still retrieve reports and keep diagnostic state', async () => {
  const calls = [];
  const result = await finishRemoteTest({
    run: async () => { calls.push('run'); return 7; },
    collect: async () => calls.push('collect'), cleanup: async () => calls.push('cleanup'),
  });
  assert.equal(result.exitCode, 7);
  assert.deepEqual(calls, ['run', 'collect']);
});

test('an interrupted SSH session still attempts report retrieval', async () => {
  let collected = false;
  const result = await finishRemoteTest({
    run: async () => { throw new Error('connection reset'); },
    collect: async () => { collected = true; }, cleanup: async () => assert.fail('must retain interrupted job'),
  });
  assert.equal(result.exitCode, 1); assert.equal(collected, true);
  assert.match(result.errors.join('\n'), /connection reset/);
});

test('missing reports cannot turn a successful worker into green CI or delete diagnostics', async () => {
  const result = await finishRemoteTest({
    run: async () => 0, collect: async () => { throw new Error('copy failed'); },
    cleanup: async () => assert.fail('must retain reports'),
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.errors.join('\n'), /copy failed/);
});

test('successful native tests collect evidence before removing their isolated checkout', async () => {
  const calls = [];
  const result = await finishRemoteTest({ run: async () => 0,
    collect: async () => calls.push('collect'), cleanup: async () => calls.push('cleanup') });
  assert.equal(result.exitCode, 0); assert.deepEqual(calls, ['collect', 'cleanup']);
});
