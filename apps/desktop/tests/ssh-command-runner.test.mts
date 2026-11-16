import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { SessionCommandRunner } from '../src/main/ssh/ssh-command-runner.js';

test('captured commands retain Unicode, exit status and command failure output', async () => {
  const runner = new SessionCommandRunner({ get: () => ({
    execute: async () => ({ stdout: Buffer.from('  caf\u00e9\n'), stderr: Buffer.from('failure\n'), exitCode: 7 }),
  }) });
  const result = await runner.run({ host: 'fixture' }, 'command');
  assert.deepEqual(result, { ok: false, stdout: 'caf\u00e9', stderr: 'failure', exitCode: 7 });
});

test('authentication remains an actionable failure rather than a command timeout', async () => {
  const runner = new SessionCommandRunner({ get: () => ({ execute: async () => { throw new Error('SSH authentication requires interaction in the connection terminal.'); } }) });
  const result = await runner.run({ host: 'fixture' }, 'command');
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, false);
  assert.match(result.stderr, /requires interaction/);
});

test('stream cancellation cancels the associated remote command', async () => {
  let aborted!: Promise<void>;
  const runner = new SessionCommandRunner({ get: () => ({ execute: async (_command, options) => {
    aborted = new Promise((resolve) => options!.signal!.addEventListener('abort', () => resolve(), { once: true }));
    options!.output!.write(Buffer.from([0, 255, 1]));
    await aborted;
    throw new Error('cancelled');
  } }) });
  const { stream } = runner.stream({ host: 'fixture' }, 'cat binary');
  const first = await stream[Symbol.asyncIterator]().next();
  assert.deepEqual(first.value, Buffer.from([0, 255, 1]));
  stream.destroy();
  await aborted;
});

test('binary input is passed as a stream and preserves timeout and buffer constraints', async () => {
  const bytes = Buffer.from([0, 255, 10, 13]);
  const input = Readable.from([bytes]);
  const runner = new SessionCommandRunner({ get: () => ({ execute: async (_command, options) => {
    assert.equal(options!.input, input);
    // The remaining budget after an (immediate) slot grant.
    assert.ok(options!.timeoutMs! <= 1234 && options!.timeoutMs! > 1200);
    assert.equal(options!.maxBufferBytes, 5678);
    return { stdout: bytes, stderr: Buffer.alloc(0), exitCode: 0 };
  } }) });
  assert.equal((await runner.run({ host: 'fixture' }, 'cat', { input, timeoutMs: 1234, maxBufferBytes: 5678 })).ok, true);
});

test('a seventeenth command waits for a session slot instead of failing', async () => {
  const release: Array<() => void> = [];
  let started = 0;
  const session = { execute: async () => {
    started += 1;
    await new Promise<void>((resolve) => release.push(resolve));
    return { stdout: Buffer.from('ok'), stderr: Buffer.alloc(0), exitCode: 0 };
  } };
  const runner = new SessionCommandRunner({ get: () => session });
  const requests = Array.from({ length: 17 }, () => runner.run({ host: 'fixture' }, 'command'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(started, 16);
  release.shift()!();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(started, 17);
  for (const unblock of release) unblock();
  assert.ok((await Promise.all(requests)).every((result) => result.ok));
});

test('streamed commands share the session slots with captured commands', async () => {
  const release: Array<() => void> = [];
  let started = 0;
  const session = { execute: async (command: string, options?: { output?: NodeJS.WritableStream }) => {
    started += 1;
    if (command === 'cat') {
      options!.output!.write(Buffer.from('file'));
      options!.output!.end();
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
    }
    await new Promise<void>((resolve) => release.push(resolve));
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
  } };
  const runner = new SessionCommandRunner({ get: () => session });
  const requests = Array.from({ length: 16 }, () => runner.run({ host: 'fixture' }, 'busy'));
  const { stream } = runner.stream({ host: 'fixture' }, 'cat');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(started, 16);
  release.shift()!();
  const streamed: Buffer[] = [];
  for await (const chunk of stream) streamed.push(chunk);
  assert.equal(streamed.map((chunk) => chunk.toString()).join(''), 'file');
  assert.equal(started, 17);
  for (const unblock of release) unblock();
  assert.ok((await Promise.all(requests)).every((result) => result.ok));
});

test('cancelling a queued command removes it without consuming a slot', async () => {
  const release: Array<() => void> = [];
  let started = 0;
  const session = { execute: async () => {
    started += 1;
    await new Promise<void>((resolve) => release.push(resolve));
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
  } };
  const runner = new SessionCommandRunner({ get: () => session });
  const busy = Array.from({ length: 16 }, () => runner.run({ host: 'fixture' }, 'busy'));
  const controller = new AbortController();
  const queued = runner.run({ host: 'fixture' }, 'queued', { signal: controller.signal });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(started, 16);
  controller.abort();
  assert.match((await queued).stderr, /cancelled/i);
  for (const unblock of release) unblock();
  await Promise.all(busy);
  assert.equal(started, 16);
});

test('time spent waiting for a slot counts against the command timeout', { timeout: 5_000 }, async () => {
  const release: Array<() => void> = [];
  let started = 0;
  const session = { execute: async () => {
    started += 1;
    await new Promise<void>((resolve) => release.push(resolve));
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
  } };
  const runner = new SessionCommandRunner({ get: () => session });
  const busy = Array.from({ length: 16 }, () => runner.run({ host: 'fixture' }, 'busy', { timeoutMs: 60_000 }));
  const queued = await runner.run({ host: 'fixture' }, 'probe', { timeoutMs: 50 });
  assert.equal(queued.ok, false);
  assert.equal(queued.timedOut, true);
  assert.match(queued.stderr, /waiting for a session slot/);
  for (const unblock of release) unblock();
  await Promise.all(busy);
  assert.equal(started, 16);
});

test('a command granted a slot late receives only its remaining timeout', { timeout: 5_000 }, async () => {
  const release: Array<() => void> = [];
  let queuedBudget = 0;
  const session = { execute: async (command: string, options?: { timeoutMs?: number }) => {
    if (command === 'queued') {
      queuedBudget = options!.timeoutMs!;
    } else {
      await new Promise<void>((resolve) => release.push(resolve));
    }
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 };
  } };
  const runner = new SessionCommandRunner({ get: () => session });
  const busy = Array.from({ length: 16 }, () => runner.run({ host: 'fixture' }, 'busy', { timeoutMs: 60_000 }));
  const queued = runner.run({ host: 'fixture' }, 'queued', { timeoutMs: 1_000 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  release.shift()!();
  assert.equal((await queued).ok, true);
  assert.ok(queuedBudget > 0 && queuedBudget <= 820, `remaining budget was ${queuedBudget}ms`);
  for (const unblock of release) unblock();
  await Promise.all(busy);
});
