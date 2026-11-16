import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import type { IPty } from 'node-pty';
import { TerminalSshSession, TerminalSshSessionRegistry } from '../src/main/ssh/terminal-session.ts';

function driver() {
  const terminals: Array<{
    args: string[];
    data(value: string): void;
    exit(code: number): void;
    failKill: boolean;
    kills: number;
  }> = [];
  return {
    terminals,
    executable: 'ssh',
    spawn(_command: string, args: string[]) {
      const terminal = {
        args, data: (_value: string) => {}, exit: (_code: number) => {},
        failKill: false, kills: 0,
      };
      terminals.push(terminal);
      return {
        onData(callback: (value: string) => void) { terminal.data = callback; return { dispose() {} }; },
        onExit(callback: (value: { exitCode: number }) => void) {
          terminal.exit = (exitCode: number) => callback({ exitCode });
          return { dispose() {} };
        },
        kill() { terminal.kills++; if (terminal.failKill) throw new Error('already exited'); },
        write() {},
      } as unknown as IPty;
    },
  };
}

async function waitFor(check: () => boolean) {
  for (let n = 0; n < 100; n++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('session transition did not complete');
}

function ready(terminal: ReturnType<typeof driver>['terminals'][number]) {
  const marker = terminal.args.at(-1)!.split(' ').at(-1)!;
  terminal.data(`${marker}:${JSON.stringify({ port: 32123, token: 'a'.repeat(43) })}\n`);
}

function within<T>(operation: Promise<T>, timeoutMs = 300): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Command did not settle during SSH startup')), timeoutMs);
    operation.then(
      (result) => { clearTimeout(timer); resolve(result); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/**
 * A session plus the SOCKS listener standing in for its real `ssh -D`.
 *
 * The session picks its port with listen(0) -> read port -> close, so the port
 * is already free again by the time the test binds it. CI runs this whole group
 * as one process per test file, and a sibling process probing in that gap can
 * be handed the same port; whoever binds second gets EADDRINUSE. That is a test
 * artefact, not a product fault — the real remote end owns the listening socket
 * — so a lost race just retries with a fresh session.
 */
async function sessionWithSocks(
  t: TestContext,
  onConnection: (socket: Socket) => void,
  attempts = 5,
) {
  for (let attempt = 1; ; attempt++) {
    const transport = driver();
    const session = new TerminalSshSession({ host: 'example', user: 'alice' }, transport);
    await waitFor(() => transport.terminals.length === 1);
    const clients = new Set<Socket>();
    const socks = createServer((socket) => {
      clients.add(socket);
      socket.on('error', () => {});
      socket.resume();
      socket.once('close', () => clients.delete(socket));
      onConnection(socket);
    });
    t.after(async () => {
      session.close();
      for (const socket of clients) socket.destroy();
      await new Promise<void>((resolve) => socks.close(() => resolve()));
    });
    try {
      socks.listen(Number(transport.terminals[0].args[2].split(':').at(-1)), '127.0.0.1');
      await once(socks, 'listening');
    } catch (error) {
      session.close();
      for (const socket of clients) socket.destroy();
      await new Promise<void>((resolve) => socks.close(() => resolve()));
      if ((error as { code?: string }).code !== 'EADDRINUSE' || attempt >= attempts) throw error;
      continue;
    }
    return { transport, session, socks, clients };
  }
}

test('command timeout includes waiting for SSH startup without closing the shared session', async (t) => {
  const transport = driver();
  const session = new TerminalSshSession({ host: 'example', user: 'alice' }, transport);
  t.after(() => session.close());
  await waitFor(() => transport.terminals.length === 1);

  await assert.rejects(within(session.execute('printf must-not-run', { timeoutMs: 25 })), /timed out/i);
  assert.equal(session.disposed, false);
  assert.equal(session.listenerCount('ready'), 0, 'timed-out commands must detach their readiness waiter');
  ready(transport.terminals[0]);
  await session.ready();
  assert.equal(session.connected, true, 'another consumer can still use the connection');
});

test('command cancellation interrupts SSH startup without cancelling another consumer', async (t) => {
  const transport = driver();
  const session = new TerminalSshSession({ host: 'example', user: 'alice' }, transport);
  t.after(() => session.close());
  await waitFor(() => transport.terminals.length === 1);
  const controller = new AbortController();
  const command = session.execute('printf must-not-run', { signal: controller.signal });
  controller.abort();

  await assert.rejects(within(command), /cancelled/i);
  assert.equal(session.disposed, false);
  assert.equal(session.listenerCount('ready'), 0, 'cancelled commands must detach their readiness waiter');
  ready(transport.terminals[0]);
  await session.ready();
  assert.equal(session.connected, true);
});

test('cancellation before a command channel opens releases its input and output streams', async (t) => {
  const transport = driver();
  const session = new TerminalSshSession({ host: 'example', user: 'alice' }, transport);
  t.after(() => session.close());
  await waitFor(() => transport.terminals.length === 1);
  const input = new PassThrough();
  const output = new PassThrough();
  const controller = new AbortController();
  const command = session.execute('cat', { input, output, signal: controller.signal });
  controller.abort();

  await assert.rejects(within(command), /cancelled/i);
  assert.equal(input.destroyed, true, 'an abandoned input producer must not stay alive');
  assert.equal(output.destroyed, true, 'an abandoned output consumer must not wait forever');
  assert.equal(session.disposed, false);
});

for (const cancel of [false, true]) {
  test(`command ${cancel ? 'cancellation' : 'timeout'} closes a stalled SOCKS handshake, not the shared SSH process`, async (t) => {
    // Deliberately accept TCP without replying to the SOCKS greeting.
    const { transport, session, socks } = await sessionWithSocks(t, () => {});
    ready(transport.terminals[0]);
    const controller = new AbortController();
    const accepted = once(socks, 'connection');
    const command = session.execute('printf must-not-run', {
      signal: controller.signal, timeoutMs: cancel ? 1_000 : 100,
    });
    const [socket] = await accepted;
    const closed = once(socket, 'close');
    if (cancel) controller.abort();

    await assert.rejects(within(command), cancel ? /cancelled/i : /timed out/i);
    await within(closed);
    assert.equal(session.connected, true);
    assert.equal(session.disposed, false);
  });
}

test('session shutdown rejects a socket still establishing TCP, without waiting for a command deadline', async (t) => {
  const transport = driver();
  const session = new TerminalSshSession({ host: 'example', user: 'alice' }, transport);
  t.after(() => session.close());
  await waitFor(() => transport.terminals.length === 1);
  ready(transport.terminals[0]);
  await session.ready();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const connect = Socket.prototype.connect;
  t.mock.method(Socket.prototype, 'connect', function (this: Socket, ...args: unknown[]) {
    const socket = Reflect.apply(connect, this, args);
    // Fault injection at the real TCP boundary: teardown before 'connect'.
    session.close();
    return socket;
  });

  await assert.rejects(within(session.openSocket(32123, controller.signal)), /closed/i);
  assert.equal(session.disposed, true);
});

test('parallel socket setup and repeated teardown do not accumulate session listeners', async (t) => {
  const { transport, session, clients } = await sessionWithSocks(t, () => {});
  ready(transport.terminals[0]);
  await session.ready();
  let highestClosedListeners = 0;
  for (let cycle = 0; cycle < 5; cycle++) {
    const controller = new AbortController();
    const pending = Array.from({ length: 20 }, () => session.openSocket(32123, controller.signal));
    const settled = Promise.allSettled(pending);
    await waitFor(() => clients.size === 20);
    highestClosedListeners = Math.max(highestClosedListeners, session.listenerCount('closed'));
    controller.abort();
    const results = await settled;
    assert.ok(results.every((result) => result.status === 'rejected'));
    await waitFor(() => clients.size === 0);
    assert.equal(session.listenerCount('closed'), 0);
    assert.equal(session.connected, true);
  }
  assert.equal(highestClosedListeners, 0, 'parallel forwarding must not grow EventEmitter teardown listeners');
});

test('closing still rejects pending authentication when the PTY kill throws', async () => {
  const transport = driver();
  const session = new TerminalSshSession({ host: 'example', user: 'alice' }, transport);
  const pending = assert.rejects(session.ready(true), /closed/);
  await waitFor(() => transport.terminals.length === 1);
  transport.terminals[0].failKill = true;
  assert.doesNotThrow(() => session.close());
  await pending;
  assert.equal(session.disposed, true);
});

test('late terminal data after cancellation cannot publish readiness', async () => {
  const transport = driver();
  const session = new TerminalSshSession({ host: 'example', user: 'alice' }, transport);
  let readyEvents = 0;
  session.on('ready', () => readyEvents++);
  await waitFor(() => transport.terminals.length === 1);
  session.close();
  ready(transport.terminals[0]);
  assert.equal(readyEvents, 0);
  assert.equal(session.connected, false);
  assert.equal(session.replay, '');
});

test('a local SOCKS bind collision retries with a new port without failing the session', async (t) => {
  const transport = driver();
  const session = new TerminalSshSession({ host: 'example', user: 'alice' }, transport);
  t.after(() => session.close());
  const connected = session.ready(true);
  void connected.catch(() => {});
  await waitFor(() => transport.terminals.length === 1);
  const first = transport.terminals[0];
  first.data('bind [127.0.0.1]:12345: Address already in use\r\nCould not request local forwarding.\r\n');
  first.exit(255);
  await waitFor(() => transport.terminals.length === 2);
  ready(transport.terminals[1]);
  await connected;
  assert.notEqual(first.args[2], transport.terminals[1].args[2]);
  assert.equal(session.connected, true);
  first.exit(255);
  assert.equal(session.connected, true, 'late exit from the old attempt must be ignored');
});

test('bind collision retry is bounded and authentication rejection is never retried silently', async () => {
  for (const collision of [false, true]) {
    const transport = driver();
    const session = new TerminalSshSession({ host: 'example', user: 'alice' }, transport);
    const closed = once(session, 'closed');
    for (let attempt = 1; attempt <= (collision ? 3 : 1); attempt++) {
      await waitFor(() => transport.terminals.length === attempt);
      const terminal = transport.terminals[attempt - 1];
      terminal.data(collision ? 'Could not request local forwarding.\r\n' : 'Permission denied (password).\r\n');
      terminal.exit(255);
    }
    await closed;
    assert.equal(transport.terminals.length, collision ? 3 : 1);
    assert.equal(session.disposed, true);
  }
});

test('registry shutdown waits for native PTY exits, including sessions already removed from the registry', async () => {
  const transport = driver();
  const registry = new TerminalSshSessionRegistry(() => transport);
  const first = { host: 'first', user: 'alice' };
  const second = { host: 'second', user: 'alice' };
  registry.get(first);
  registry.get(second);
  await waitFor(() => transport.terminals.length === 2);
  registry.close(first);
  let settled = false;
  const stopped = registry.closeAll();
  assert.ok(stopped instanceof Promise, 'shutdown must expose completion of native process cleanup');
  const completion = stopped.then(() => { settled = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  assert.deepEqual(transport.terminals.map((terminal) => terminal.kills), [1, 1]);
  transport.terminals[1].exit(0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'the removed first session still owns a pending native exit');
  transport.terminals[0].exit(0);
  await completion;
  assert.equal(settled, true);
});

test('a PTY that does not publish exit cannot hold shutdown indefinitely', async () => {
  const transport = driver();
  const session = new TerminalSshSession({ host: 'example', user: 'alice' }, transport);
  await waitFor(() => transport.terminals.length === 1);
  await within(session.closeAndWait(25));
  assert.equal(session.disposed, true);
  assert.equal(transport.terminals[0].kills, 1);
  transport.terminals[0].exit(0);
});
