import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { randomBytes } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { test as nodeTest } from 'node:test';
import { remoteSessionAgent } from '../src/main/ssh/remote-session-agent.js';
import { executeSessionCommand } from '../src/main/ssh/session-channel.js';

/**
 * A liveness bound, not part of any assertion.
 *
 * These cases spawn a real bridge, open real sockets, and poll `ps` through
 * `execFileSync` up to fifty times while they wait for a process group to be
 * reaped. Every one of those is a process spawn, and on a loaded CI container
 * spawning is the slow part: locally each case finishes in about 560ms, and in
 * CI one overran a ten-second deadline by 203ms and took the pipeline with it.
 *
 * What the tests actually assert is bounded by their own poll loop -- fifty
 * attempts, twenty milliseconds apart -- so an orphaned process still fails
 * here within a second. This only stops a slow runner being reported as a
 * reaping bug.
 */
const BRIDGE_TEST_TIMEOUT_MS = 60_000;

// The bridge runs on POSIX SSH hosts; Windows client coverage uses the live fixture.
const test = process.platform === 'win32' ? nodeTest.skip : nodeTest;

async function startAgent(t: { after: (fn: () => Promise<void>) => void }) {
  const child = spawn(process.env.TEST_PYTHON || 'python3', ['-u', '-c', remoteSessionAgent, 'test-ready'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = once(child, 'exit');
  t.after(async () => { child.stdin.end(); await exited; assert.equal(stderr, ''); });
  const info = await new Promise<{ port: number; token: string }>((resolve, reject) => {
    let text = '';
    child.stdout.on('data', (chunk) => {
      text += chunk;
      const match = /test-ready:(\{[^\r\n]+\})/.exec(text);
      if (match) resolve(JSON.parse(match[1]));
    });
    child.once('exit', () => reject(new Error(`Agent exited before ready: ${stderr}`)));
    child.once('error', reject);
  });
  const connect = async () => {
    const socket = createConnection({ host: '127.0.0.1', port: info.port, allowHalfOpen: true });
    await once(socket, 'connect');
    return socket;
  };
  return { connect, info, child, exited };
}

test('executes concurrent commands with separate stdout, stderr and exit status', { timeout: BRIDGE_TEST_TIMEOUT_MS }, async (t) => {
  const { connect, info } = await startAgent(t);
  const results = await Promise.all([
    executeSessionCommand(await connect(), info.token, 'printf hello; printf warning >&2; exit 7'),
    executeSessionCommand(await connect(), info.token, 'printf second'),
  ]);
  assert.equal(results[0].stdout.toString(), 'hello');
  assert.equal(results[0].stderr.toString(), 'warning');
  assert.equal(results[0].exitCode, 7);
  assert.equal(results[1].stdout.toString(), 'second');
  assert.equal(results[1].exitCode, 0);
});

test('streams binary stdin without UTF-8 or newline conversion', { timeout: 15_000 }, async (t) => {
  const { connect, info } = await startAgent(t);
  const bytes = randomBytes(3 * 1024 * 1024);
  const chunks = Readable.from((function* () {
    for (let offset = 0; offset < bytes.length; offset += 31337) yield bytes.subarray(offset, offset + 31337);
  })());
  const result = await executeSessionCommand(await connect(), info.token, 'cat', { input: chunks });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.stdout, bytes);
});

test('rejects a bad session token without running a command', { timeout: BRIDGE_TEST_TIMEOUT_MS }, async (t) => {
  const { connect } = await startAgent(t);
  await assert.rejects(executeSessionCommand(await connect(), 'wrong', 'echo must-not-run'), /auth/i);
});

test('unauthenticated connections cannot exhaust the command slots', { timeout: BRIDGE_TEST_TIMEOUT_MS }, async (t) => {
  const { connect, info } = await startAgent(t);
  const idle = await Promise.all(Array.from({ length: 16 }, () => connect()));
  t.after(() => { for (const socket of idle) socket.destroy(); });
  const result = await executeSessionCommand(await connect(), info.token, 'printf ok');
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.toString(), 'ok');
});

test('a command arriving during slot teardown waits instead of failing', { timeout: 15_000 }, async (t) => {
  const { connect, info } = await startAgent(t);
  const running = Array.from({ length: 16 }, async () => executeSessionCommand(await connect(), info.token, 'sleep 0.5'));
  await new Promise((resolve) => setTimeout(resolve, 150));
  const result = await executeSessionCommand(await connect(), info.token, 'printf waited');
  assert.equal(result.stdout.toString(), 'waited');
  await Promise.all(running);
});

test('file output respects stream backpressure without retaining the entire file', { timeout: BRIDGE_TEST_TIMEOUT_MS }, async (t) => {
  const { connect, info } = await startAgent(t);
  const output = new PassThrough({ highWaterMark: 1024 });
  const bytes = randomBytes(1024 * 1024);
  const received: Buffer[] = [];
  const read = (async () => {
    for await (const chunk of output) {
      received.push(chunk);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  })();
  const result = await executeSessionCommand(await connect(), info.token, 'cat', { input: bytes, output, maxBufferBytes: 1024 });
  await read;
  assert.deepEqual(Buffer.concat(received), bytes);
  assert.equal(result.stdout.length, 0);
});

test('times out a stalled command without poisoning the next command', { timeout: BRIDGE_TEST_TIMEOUT_MS }, async (t) => {
  const { connect, info } = await startAgent(t);
  await assert.rejects(executeSessionCommand(await connect(), info.token, 'sleep 30', { timeoutMs: 100 }), /timed out/i);
  const next = await executeSessionCommand(await connect(), info.token, 'echo alive');
  assert.equal(next.stdout.toString(), 'alive\n');
});

test('bounds command output and cancels the producing command', { timeout: BRIDGE_TEST_TIMEOUT_MS }, async (t) => {
  const { connect, info } = await startAgent(t);
  await assert.rejects(executeSessionCommand(await connect(), info.token, 'yes output', { maxBufferBytes: 1024 }), /limit/i);
  assert.equal((await executeSessionCommand(await connect(), info.token, 'printf ok')).stdout.toString(), 'ok');
});

test('closing the SSH input shuts down the agent and its active commands', { timeout: BRIDGE_TEST_TIMEOUT_MS }, async (t) => {
  const { connect, info, child, exited } = await startAgent(t);
  const command = executeSessionCommand(await connect(), info.token, 'sleep 30');
  const rejected = assert.rejects(command, /closed|ended|reset/i);
  child.stdin.end();
  await exited;
  await rejected;
});

for (const signal of ['SIGTERM', 'SIGHUP', null] as const) {
test(`closing the SSH bridge via ${signal ?? 'stdin EOF'} does not orphan an active command`, { timeout: BRIDGE_TEST_TIMEOUT_MS }, async (t) => {
  const { connect, info, child, exited } = await startAgent(t);
  const output = new PassThrough();
  const started = once(output, 'data');
  let pid = 0;
  t.after(() => { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* Already reaped. */ } } });
  // The command's own timeout is a competing timer, not part of what this
  // asserts. At the 30s default it can fire before the killed bridge's socket
  // close reaches the client on a loaded runner, and the rejection then reads
  // "timed out" instead of "closed" -- a fixture race reported as a failure of
  // the behaviour under test. Raised so the close is what the assertion sees;
  // if it never arrives the case still fails, on the test's own 60s deadline.
  const rejected = assert.rejects(
    executeSessionCommand(await connect(), info.token, 'echo $$; exec sleep 60', { output, timeoutMs: 50_000 }),
    /closed|ended|reset/i,
  );
  const [data] = await started;
  pid = Number(data.toString().trim());
  assert.ok(pid > 0);
  if (signal) child.kill(signal);
  else child.stdin.end();
  await exited;
  await rejected;
  const running = () => {
    try { return !/^\s*Z/.test(execFileSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' })); }
    catch { return false; }
  };
  for (let n = 0; n < 50 && running(); n++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(running(), false, 'bridge termination must reap its active command group');
});
}

test('bridge shutdown preserves a deliberately detached daemon', { timeout: BRIDGE_TEST_TIMEOUT_MS }, async (t) => {
  const { connect, info, child, exited } = await startAgent(t);
  let pid = 0;
  t.after(() => { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* Already reaped. */ } } });
  const result = await executeSessionCommand(await connect(), info.token,
    `"$CAIRNLY_SSH_SESSION_PYTHON" -c 'import subprocess; print(subprocess.Popen(["sleep", "60"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True).pid)'`);
  assert.equal(result.exitCode, 0);
  pid = Number(result.stdout.toString().trim());
  assert.ok(pid > 0);
  child.kill('SIGHUP');
  await exited;
  const status = execFileSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' }).trim();
  assert.ok(status && !status.startsWith('Z'), 'detached runtime daemons must outlive SSH');
});

test('cancelling after the command shell exits terminates its remaining child process group', { timeout: BRIDGE_TEST_TIMEOUT_MS }, async (t) => {
  const { connect, info } = await startAgent(t);
  const output = new PassThrough();
  // Cancel once the shell has printed its child's PID, not after a fixed
  // delay: on a loaded host the command may not have started within one.
  const cancel = new AbortController();
  let printed = '';
  let pid = 0;
  output.on('data', (chunk) => {
    printed += chunk.toString();
    if (!printed.includes('\n')) return;
    pid = Number(printed.trim());
    cancel.abort();
  });
  t.after(() => { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* Already reaped. */ } } });
  await assert.rejects(executeSessionCommand(await connect(), info.token, 'sleep 60 & echo $!', { output, signal: cancel.signal }), /cancelled/);
  assert.ok(pid > 0);
  const running = () => {
    try { return !/^\s*Z/.test(execFileSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' })); }
    catch { return false; }
  };
  for (let n = 0; n < 250 && running(); n++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(running(), false, 'the exited shell must not leave its sleep process alive');
});
