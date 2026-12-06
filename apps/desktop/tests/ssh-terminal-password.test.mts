import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { once } from 'node:events';
import { promisify, stripVTControlCharacters } from 'node:util';
import * as pty from 'node-pty';
import { SSH_INTERACTION_REQUIRED, TerminalSshSessionRegistry } from '../src/main/ssh/terminal-session.js';
import { AuthenticationTerminalViews } from '../src/main/ssh/authentication-views.js';
import { SessionCommandRunner } from '../src/main/ssh/ssh-command-runner.js';
import { createRuntimeForward } from '../src/main/ssh/runtime-forward.js';
import { SSH_AUTHENTICATION_READY_SEQUENCE } from '../src/shared/terminal-types.js';

const testOptions = { skip: !process.env.SSH_FIXTURE_INFO, timeout: 45_000 };

async function setup(t: TestContext, options: {
  mfa?: boolean; unknownHost?: boolean; proxyJump?: boolean;
  key?: 'plain' | 'encrypted'; changedHostKey?: boolean; agent?: boolean; includedMatch?: boolean;
} = {}) {
  const fixture = JSON.parse(await readFile(process.env.SSH_FIXTURE_INFO!, 'utf8'));
  const port = Number(process.env.SSH_FIXTURE_PORT || fixture.port);
  const dir = await mkdtemp(join(tmpdir(), 'cairnly-ssh-password-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hostsPath = join(dir, 'known_hosts').replaceAll('\\', '/');
  const configPath = join(dir, 'config');
  if (!options.unknownHost) {
    const key = Buffer.from(fixture.publicKey, 'base64');
    if (options.changedHostKey) key[key.length - 1] ^= 1;
    await writeFile(hostsPath, [...new Set([port, fixture.port])].map((value) => `[127.0.0.1]:${value} ssh-rsa ${key.toString('base64')}\n`).join(''));
  }
  const identityFile = options.key || options.agent ? join(dir, 'identity') : undefined;
  if (identityFile) await writeFile(identityFile, options.key === 'encrypted' ? fixture.encryptedIdentityKey : fixture.identityKey, { mode: 0o600 });
  const agentSocket = join(dir, 'agent.sock');
  if (options.agent) {
    const agent = spawn('/usr/bin/ssh-agent', ['-D', '-a', agentSocket], { stdio: ['ignore', 'ignore', 'pipe'] });
    let agentError = '';
    agent.stderr.on('data', chunk => { agentError += chunk; });
    t.after(async () => {
      if (agent.exitCode !== null || agent.signalCode !== null) return;
      const exited = once(agent, 'exit'); agent.kill('SIGTERM'); await exited;
    });
    for (let attempt = 0; ; attempt++) {
      try { await access(agentSocket); break; } catch {}
      assert.ok(attempt < 100 && agent.exitCode === null && agent.signalCode === null, agentError || 'private SSH agent did not start');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await promisify(execFile)('/usr/bin/ssh-add', [identityFile!], {
      env: { ...process.env, SSH_AUTH_SOCK: agentSocket }, timeout: 5_000,
    });
  }
  const jumpConfig = options.proxyJump
    ? `Host fixture-jump\n HostName 127.0.0.1\n User fixture\n Port ${port}\nHost fixture-target\n HostName 127.0.0.1\n ProxyJump fixture-jump\n`
    : '';
  let includedConfig = '';
  if (options.includedMatch) {
    const includedPath = join(dir, 'included-config');
    await writeFile(includedPath, 'Match originalhost fixture-target user fixture\n HostName 127.0.0.1\n');
    includedConfig = `Include "${includedPath}"\n`;
  }
  await writeFile(configPath, `${includedConfig}Host *\n UserKnownHostsFile "${hostsPath}"\n StrictHostKeyChecking ${options.unknownHost ? 'ask' : 'yes'}\n PreferredAuthentications ${options.key || options.agent ? 'publickey' : options.mfa ? 'keyboard-interactive' : 'password'}\n IdentitiesOnly ${options.agent ? 'no' : 'yes'}\n IdentityAgent ${options.agent ? `"${agentSocket}"` : 'none'}\n${options.agent ? ' IdentityFile none\n' : ''}${jumpConfig}`);
  const registry = new TerminalSshSessionRegistry(() => ({
    executable: process.env.TEST_SSH || (process.platform === 'win32' ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe' : '/usr/bin/ssh'),
    spawn: (command, args, options) => pty.spawn(command, ['-F', configPath, ...args], options),
  }));
  t.after(() => registry.closeAll());
  const identity = { host: '127.0.0.1', user: options.key || options.agent ? 'fixture-key' : options.mfa ? 'fixture-mfa' : 'fixture', sshPort: options.proxyJump ? fixture.port : port,
    ...(identityFile && !options.agent ? { identityFile } : {}),
    ...(options.proxyJump || options.includedMatch ? { configAlias: 'fixture-target' } : {}),
  };
  const session = registry.get(identity);
  if (process.env.SSH_TEST_DIAGNOSTICS) {
    session.on('data', (data) => t.diagnostic(JSON.stringify(data).replaceAll(fixture.password, '[redacted]')));
  }
  return { fixture, registry, identity, session, hostsPath };
}

test('closing the authentication view retains commands and authenticated runtime traffic on the same SSH session', testOptions, async (t) => {
  const { fixture, registry, identity, session } = await setup(t);
  const commands = new SessionCommandRunner(registry);
  const initial = await commands.run(identity, 'printf before-auth');
  assert.equal(initial.ok, false);
  assert.equal(initial.stderr, SSH_INTERACTION_REQUIRED);

  const views = new AuthenticationTerminalViews(registry);
  t.after(() => views.clear());
  const authenticated = new Promise<void>((resolve) => {
    views.on('data', ({ id, data }) => {
      if (id === 'auth-test' && data.includes(SSH_AUTHENTICATION_READY_SEQUENCE)) resolve();
    });
  });
  const view = views.attach('auth-test', { type: 'ssh', ...identity, port: identity.sshPort, sessionMode: 'authentication' });
  assert.match(stripVTControlCharacters(view.replay), /password:/);
  views.write('auth-test', `${fixture.password}\r`);
  await authenticated;
  views.detach('auth-test');
  assert.equal(views.has('auth-test'), false);
  assert.equal(registry.get(identity), session);
  assert.equal(session.connected, true);
  assert.equal((await commands.run(identity, 'printf after-dialog')).stdout, 'after-dialog');
  const { stream } = commands.stream(identity, 'printf streamed-file');
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), 'streamed-file');
  for (const command of ['printf partial; printf denied >&2; exit 7', 'printf partial; sleep 30']) {
    const controller = new AbortController();
    const { stream: failedStream } = commands.stream(identity, command);
    if (command.includes('sleep')) {
      failedStream.once('data', () => controller.abort());
      controller.signal.addEventListener('abort', () => failedStream.destroy(new Error('user cancelled')));
    }
    await assert.rejects(async () => {
      for await (const _chunk of failedStream) { /* Consume until failure. */ }
    }, command.includes('sleep') ? /user cancelled/ : /denied/);
  }

  const forward = await createRuntimeForward(session, fixture.runtimePort);
  t.after(() => forward.close());
  const url = `http://127.0.0.1:${forward.localPort}`;
  const headers = { authorization: `Bearer ${fixture.runtimeToken}` };
  assert.equal((await fetch(`${url}/health`)).status, 401);
  assert.equal(await (await fetch(`${url}/health`, { headers })).text(), 'healthy');
  const body = randomBytes(256_000);
  const response = await fetch(`${url}/echo`, { method: 'POST', headers, body });
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), body);
  assert.equal(registry.get(identity), session);
  registry.close(identity);
  await assert.rejects(fetch(`${url}/health`, { headers }));
});

test('native OpenSSH password prompt authenticates the retained command connection', testOptions, async (t) => {
  const { fixture, registry, identity, session } = await setup(t);
  await assert.rejects(session.ready(), { message: SSH_INTERACTION_REQUIRED });
  assert.equal(session.disposed, false, 'requesting interaction must retain the waiting process');
  const ready = session.ready(true);
  session.write(`${fixture.password}\r`);
  await ready;
  assert.equal(registry.get(identity), session);
  const bytes = randomBytes(500_000);
  assert.deepEqual((await session.execute('cat', { input: bytes })).stdout, bytes);
  const commands = await Promise.all([session.execute('printf first'), session.execute('printf second')]);
  assert.deepEqual(commands.map((result) => result.stdout.toString()), ['first', 'second']);
  assert.ok(!session.replay.includes(fixture.password), 'password must not be echoed');
  assert.ok(!session.replay.includes('"token"'), 'transport token must not reach terminal replay');
  registry.close(identity);
  assert.equal(session.connected, false);
});

test('keyboard-interactive MFA remains on the same native terminal connection', testOptions, async (t) => {
  const { fixture, session } = await setup(t, { mfa: true });
  await assert.rejects(session.ready(), { message: SSH_INTERACTION_REQUIRED });
  const ready = session.ready(true);
  const secondPrompt = once(session, 'authentication');
  session.write(`${fixture.password}\r`);
  await secondPrompt;
  assert.match(stripVTControlCharacters(session.replay), /Verification code:/);
  session.write(`${fixture.code}\r`);
  await ready;
  assert.equal((await session.execute('printf mfa-connected')).stdout.toString(), 'mfa-connected');
});

test('unknown host requires explicit trust before the password prompt', testOptions, async (t) => {
  const { fixture, session, hostsPath } = await setup(t, { unknownHost: true });
  await assert.rejects(session.ready(), { message: SSH_INTERACTION_REQUIRED });
  assert.match(stripVTControlCharacters(session.replay), /yes\/no/);
  const ready = session.ready(true);
  const passwordPrompt = once(session, 'authentication');
  session.write('yes\r');
  await passwordPrompt;
  assert.match(stripVTControlCharacters(session.replay), /password:/);
  session.write(`${fixture.password}\r`);
  await ready;
  assert.ok((await readFile(hostsPath, 'utf8')).includes(fixture.publicKey));
});

test('cancelling a password prompt rejects its waiter and allows a fresh attempt', testOptions, async (t) => {
  const { session, registry, identity } = await setup(t);
  await assert.rejects(session.ready(), { message: SSH_INTERACTION_REQUIRED });
  const waiting = session.ready(true);
  registry.close(identity);
  await assert.rejects(waiting, /closed/);
  const next = registry.get(identity);
  assert.notEqual(next, session);
  await assert.rejects(next.ready(), { message: SSH_INTERACTION_REQUIRED });
});

test('ProxyJump can authenticate both hops without a separate warm-up connection', testOptions, async (t) => {
  const { fixture, session } = await setup(t, { proxyJump: true });
  let prompts = 0;
  session.on('authentication', () => {
    prompts++;
    session.write(`${fixture.password}\r`);
  });
  await session.ready(true);
  assert.equal(prompts, 2);
  assert.equal((await session.execute('printf jumped')).stdout.toString(), 'jumped');
});

test('native public-key authentication does not request interaction or leak key data', testOptions, async (t) => {
  const { fixture, session } = await setup(t, { key: 'plain' });
  let prompts = 0;
  session.on('authentication', () => prompts++);
  await session.ready();
  assert.equal(prompts, 0);
  assert.equal((await session.execute('printf keyed')).stdout.toString(), 'keyed');
  assert.ok(!session.replay.includes(fixture.identityKey));
  assert.ok(!session.replay.includes('"token"'));
});

test('native authentication uses an isolated SSH agent without a key argument or prompt', testOptions, async (t) => {
  if (process.platform === 'win32') { t.skip('requires the POSIX foreground ssh-agent fixture'); return; }
  const { fixture, identity, session } = await setup(t, { agent: true });
  assert.equal(identity.identityFile, undefined);
  let prompts = 0;
  session.on('authentication', () => prompts++);
  await session.ready();
  assert.equal(prompts, 0);
  assert.equal((await session.execute('printf agent-authenticated')).stdout.toString(), 'agent-authenticated');
  assert.ok(!session.replay.includes(fixture.identityKey));
});

test('native OpenSSH respects Include and Match when resolving a configured alias', testOptions, async (t) => {
  const { fixture, session } = await setup(t, { includedMatch: true });
  await assert.rejects(session.ready(), { message: SSH_INTERACTION_REQUIRED });
  const ready = session.ready(true);
  session.write(`${fixture.password}\r`);
  await ready;
  assert.equal((await session.execute('printf matched-alias')).stdout.toString(), 'matched-alias');
});

test('an encrypted private key uses the native passphrase prompt on the retained connection', testOptions, async (t) => {
  const { fixture, registry, identity, session } = await setup(t, { key: 'encrypted' });
  await assert.rejects(session.ready(), { message: SSH_INTERACTION_REQUIRED });
  assert.match(stripVTControlCharacters(session.replay), /passphrase/i);
  const ready = session.ready(true);
  session.write(`${fixture.passphrase}\r`);
  await ready;
  assert.equal(registry.get(identity), session);
  assert.equal((await session.execute('printf unlocked')).stdout.toString(), 'unlocked');
  assert.ok(!session.replay.includes(fixture.passphrase));
  assert.ok(!session.replay.includes('"token"'));
});

test('a changed host key fails closed without rewriting trust or asking for a password', testOptions, async (t) => {
  const { fixture, session, hostsPath } = await setup(t, { changedHostKey: true });
  const priorTrust = await readFile(hostsPath, 'utf8');
  let prompts = 0;
  session.on('authentication', () => prompts++);
  await assert.rejects(session.ready(true), /host key|host identification/i);
  assert.equal(prompts, 0);
  assert.equal(session.disposed, true);
  assert.equal(await readFile(hostsPath, 'utf8'), priorTrust);
  assert.ok(!session.replay.includes(fixture.password));
});

test('declining an unknown host leaves trust unchanged and permits a fresh attempt', testOptions, async (t) => {
  const { session, registry, identity, hostsPath } = await setup(t, { unknownHost: true });
  await assert.rejects(session.ready(), { message: SSH_INTERACTION_REQUIRED });
  const waiting = session.ready(true);
  session.write('no\r');
  await assert.rejects(waiting, /verification failed|session exited/i);
  await assert.rejects(readFile(hostsPath), { code: 'ENOENT' });
  const next = registry.get(identity);
  assert.notEqual(next, session);
  await assert.rejects(next.ready(), { message: SSH_INTERACTION_REQUIRED });
});

test('a rejected password can be corrected without replacing the authentication process', testOptions, async (t) => {
  const { fixture, session, registry, identity } = await setup(t);
  await assert.rejects(session.ready(), { message: SSH_INTERACTION_REQUIRED });
  const waiting = session.ready(true);
  const retryPrompt = once(session, 'authentication');
  session.write('synthetic-wrong-password\r');
  await retryPrompt;
  session.write(`${fixture.password}\r`);
  await waiting;
  assert.equal(registry.get(identity), session);
  assert.equal((await session.execute('printf retried')).stdout.toString(), 'retried');
});
