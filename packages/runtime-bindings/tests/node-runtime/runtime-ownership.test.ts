import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalRuntimeCliAdapter, parseRuntimeStatusJson, serializeRuntimeStatusJson } from '../../src/node-runtime/runtime-cli.js';
import { RuntimeReadyError } from '../../src/runtime-api/runtime.js';

// Lease arbitration and owner replacement races are tested in Python's
// test_daemon_control.py and test_daemon_control_e2e.py. Bindings forward the
// CLI result without reinterpreting ownership or trying a second control path.
for (const operation of ['ensureReady', 'restart', 'freshInstallAndStart', 'stop'] as const) {
  test(`${operation} forwards CLI ownership refusal without repairing or retrying`, async () => {
    const commands: string[] = [];
    const adapter = createLocalRuntimeCliAdapter({
      runtimeBinary: '/isolated/runtime',
      repairRuntime: () => { commands.push('repair'); },
      fetchImpl: async () => { throw new Error('Ownership must be resolved by the CLI'); },
    }, { runSync: (_command, args) => {
      commands.push(args[0]!);
      if (args[0] === '--version') return { status: 0, stdout: '1.0.0', stderr: '' };
      return { status: 3, stderr: '', stdout: JSON.stringify({
        ok: false, error: 'runtime_storage_owned',
        message: 'This data directory belongs to another Runtime instance.',
      }) };
    } });
    await assert.rejects(adapter[operation](), (error: unknown) => {
      assert.ok(error instanceof RuntimeReadyError);
      assert.equal(error.code, 'runtime_storage_owned');
      return true;
    });
    assert.deepEqual(commands, operation === 'stop' || operation === 'freshInstallAndStart'
      ? ['stop'] : ['--version', 'ensure']);
  });
}

test('owner protocol fields survive status serialization', () => {
  const raw = { running: true, healthy: true, pid: 1, port: 2, lock_path: '/tmp/test-runtime.lock',
    version: '1', storage_owner_id: 'owner', shared_runtime: true, storage_conflict: true };
  assert.deepEqual(serializeRuntimeStatusJson(parseRuntimeStatusJson(JSON.stringify(raw))), raw);
});
