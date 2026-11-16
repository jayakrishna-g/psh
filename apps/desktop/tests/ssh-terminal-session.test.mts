import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TerminalSessionOutput, sshTerminalHasPrompt, terminalSessionArgs, terminalSessionKey } from '../src/main/ssh/terminal-session.js';

test('Windows console erase and cursor sequences do not hide a host-trust prompt', () => {
  assert.equal(sshTerminalHasPrompt('Are you sure you want to continue connecting (yes/no/[fingerprint])?\x1b[18X\x1b[1C'), true);
  assert.equal(sshTerminalHasPrompt('Security answer: '), true);
  assert.equal(sshTerminalHasPrompt('Security answer: \r\n'), false);
});

test('native session owns its SSH process without borrowing an authenticated master', () => {
  const args = terminalSessionArgs({ host: 'example', user: 'alice', sshPort: 2222, configAlias: 'jumped', identityFile: '/tmp/key with spaces' }, 32123, 'nonce');
  assert.ok(args.includes('-T'));
  assert.ok(!args.includes('-tt'));
  assert.ok(args.includes('127.0.0.1:32123'));
  assert.ok(args.includes('ControlPath=none'));
  assert.ok(args.includes('BatchMode=no'));
  assert.ok(!args.some((value) => value.startsWith('StrictHostKeyChecking=')));
  assert.equal(args.at(-2), 'jumped');
  assert.match(args.at(-1)!, /^exec sh -c /);
  assert.equal(args[args.indexOf('-i') + 1], '/tmp/key with spaces');
});

test('native session args parse on OpenSSH older than 8.7, including Windows built-in ssh', () => {
  const args = terminalSessionArgs({ host: 'example', user: 'alice' }, 32123, 'nonce');
  for (const option of ['ForkAfterAuthentication', 'StdinNull', 'SessionType']) {
    assert.ok(!args.some((value) => value.startsWith(`${option}=`)), option);
  }
});

test('identities distinguish user, alias, port and key so auth cannot cross hosts', () => {
  const base = { host: 'example', user: 'alice', configAlias: 'dev' };
  const key = terminalSessionKey(base);
  for (const other of [{ user: 'bob' }, { configAlias: 'other' }, { sshPort: 2222 }, { identityFile: '/key' }]) {
    assert.notEqual(terminalSessionKey({ ...base, ...other }), key);
  }
});

test('readiness metadata is removed at every possible terminal chunk boundary', () => {
  const marker = 'random-marker';
  const token = 'a'.repeat(43);
  const source = `Password: \r\n${marker}:${JSON.stringify({ port: 12345, token })}\r\n`;
  for (let split = 0; split <= source.length; split++) {
    const parser = new TerminalSessionOutput(marker);
    const output = parser.push(source.slice(0, split)) + parser.push(source.slice(split));
    assert.equal(output, 'Password: \r\n');
    assert.deepEqual(parser.endpoint, { port: 12345, token });
    assert.ok(!output.includes(token));
  }
});

test('invalid readiness payloads cannot select an arbitrary endpoint', () => {
  for (const payload of [{ port: 0, token: 'a'.repeat(43) }, { port: 70000, token: 'a'.repeat(43) }, { port: 1234, token: '' }]) {
    const parser = new TerminalSessionOutput('marker');
    assert.throws(() => parser.push(`marker:${JSON.stringify(payload)}\n`), /invalid/i);
  }
});
