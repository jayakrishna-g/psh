import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { SSH_AUTHENTICATION_READY_SEQUENCE } from '../src/shared/terminal-types.js';
import { AuthenticationTerminalViews } from '../src/main/ssh/authentication-views.js';

class Session extends EventEmitter {
  connected = false;
  disposed = false;
  replay = 'Password: ';
  writes: string[] = [];
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private pending = new Promise<void>((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
  ready() { return this.connected ? Promise.resolve() : this.pending; }
  write(data: string) { this.writes.push(data); }
  close() { this.disposed = true; this.rejectReady(new Error('cancelled')); }
  authenticate() { this.connected = true; this.resolveReady(); }
}

test('closing an authenticated view retains the connection and replay supports reattachment', async () => {
  const session = new Session();
  const views = new AuthenticationTerminalViews({ get: () => session });
  const target = { type: 'ssh' as const, host: 'fixture', user: 'test' };
  assert.equal(views.attach('first', target).replay, 'Password: ');
  views.write('first', 'password\r');
  assert.deepEqual(session.writes, ['password\r']);
  session.authenticate();
  await Promise.resolve();
  views.detach('first');
  assert.equal(session.disposed, false);
  assert.ok(views.attach('second', target).replay.includes(SSH_AUTHENTICATION_READY_SEQUENCE));
  views.clear();
});

test('cancelling the final pending view cancels authentication but not a different host', async () => {
  const first = new Session();
  const second = new Session();
  const views = new AuthenticationTerminalViews({ get: (identity) => identity.host === 'first' ? first : second });
  views.attach('a', { type: 'ssh', host: 'first' });
  views.attach('b', { type: 'ssh', host: 'second' });
  views.detach('a');
  assert.equal(first.disposed, true);
  assert.equal(second.disposed, false);
  views.clear();
  await Promise.resolve();
});

test('two views share pending authentication and detached views receive no late events', async () => {
  const session = new Session();
  const views = new AuthenticationTerminalViews({ get: () => session });
  const output: string[] = [];
  views.on('data', ({ id }) => output.push(id));
  views.attach('a', { type: 'ssh', host: 'fixture' });
  views.attach('b', { type: 'ssh', host: 'fixture' });
  views.detach('a');
  assert.equal(session.disposed, false);
  session.authenticate();
  await Promise.resolve();
  assert.deepEqual(output, ['b']);
  views.clear();
});

test('reattaching the same view id does not deliver a stale completion to its replacement', async () => {
  const session = new Session();
  const views = new AuthenticationTerminalViews({ get: () => session });
  const output: string[] = [];
  views.on('data', ({ id }) => output.push(id));
  const target = { type: 'ssh' as const, host: 'fixture' };
  views.attach('a', target);
  views.attach('b', target);
  views.detach('a');
  views.attach('a', target);
  session.authenticate();
  await Promise.resolve();
  assert.deepEqual(output, ['b', 'a']);
  views.clear();
});
