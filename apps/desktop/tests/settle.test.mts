import assert from 'node:assert/strict';
import test from 'node:test';
import { settle, settleSync } from '../src/renderer/src/lib/settle.ts';

test('settle resolves to the value of a call that succeeds', async () => {
  assert.deepEqual(await settle(async () => 42), { ok: true, value: 42 });
  assert.deepEqual(await settle(() => 'sync'), { ok: true, value: 'sync' });
});

test('settle resolves to the error of a call that rejects or throws', async () => {
  const failure = new Error('nope');
  assert.deepEqual(await settle(async () => { throw failure; }), { ok: false, error: failure });
  assert.deepEqual(await settle(() => { throw failure; }), { ok: false, error: failure });
  assert.deepEqual(await settle(() => Promise.reject('plain')), { ok: false, error: 'plain' });
});

test('settle waits for the call before the caller continues', async () => {
  const order: string[] = [];
  const settled = settle(async () => {
    await Promise.resolve();
    order.push('call');
  });
  order.push('before await');
  await settled;
  order.push('cleanup');
  assert.deepEqual(order, ['before await', 'call', 'cleanup']);
});

test('settleSync returns the value or the thrown error', () => {
  assert.deepEqual(settleSync(() => JSON.parse('{"a":1}')), { ok: true, value: { a: 1 } });
  const parsed = settleSync(() => JSON.parse('{'));
  assert.equal(parsed.ok, false);
  assert.ok(!parsed.ok && parsed.error instanceof SyntaxError);
});
