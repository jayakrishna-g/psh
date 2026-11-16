// Test-only server: production continues to use the system OpenSSH client.
import { createRequire } from 'node:module';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { writeFile, unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { createServer } from 'node:http';
const require = createRequire(import.meta.url);
const { Server, utils } = require(process.env.SSH_FIXTURE_LIBRARY || 'ssh2');
const infoPath = process.env.SSH_FIXTURE_INFO;
if (!infoPath) throw new Error('SSH_FIXTURE_INFO must point to a private test file');
const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
const password = randomBytes(24).toString('hex');
const code = randomBytes(6).toString('hex');
const passphrase = randomBytes(24).toString('hex');
const userKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const identityKey = userKey.export({ type: 'pkcs1', format: 'pem' });
const encryptedIdentityKey = userKey.export({ type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase });
const acceptedUserKey = utils.parseKey(identityKey);
const runtimeToken = randomBytes(24).toString('hex');
const runtime = createServer(async (request, response) => {
  if (request.headers.authorization !== `Bearer ${runtimeToken}`) {
    response.writeHead(401).end();
    return;
  }
  if (request.url === '/health') { response.end('healthy'); return; }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  response.end(Buffer.concat(chunks));
});
await new Promise((resolve) => runtime.listen(0, '127.0.0.1', resolve));
const runtimePort = runtime.address().port;
const clients = new Set();
let authentications = 0;
const server = new Server({ hostKeys: [key] }, (client) => {
  let clientClosed = false;
  clients.add(client);
  const ports = new Set();
  const cleanups = new Set();
  const closeClient = () => {
    if (clientClosed) return;
    clientClosed = true;
    clients.delete(client);
    for (const cleanup of cleanups) cleanup();
    cleanups.clear();
  };
  client.on('error', () => {});
  // ssh2 tears down compression before emitting 'end', not just 'close'.
  // Stop pipe writes immediately so late EOF cannot write to a freed encoder.
  client.once('end', closeClient);
  client.once('close', closeClient);
  client.on('authentication', (context) => {
    if (context.username === 'fixture-key') {
      if (context.method !== 'publickey' || !context.key.data.equals(acceptedUserKey.getPublicSSH())
        || (context.signature && acceptedUserKey.verify(context.blob, context.signature, context.hashAlgo) !== true)) {
        context.reject(['publickey']);
        return;
      }
      if (context.signature) authentications++;
      context.accept();
      return;
    }
    if (context.username === 'fixture-mfa') {
      if (context.method !== 'keyboard-interactive') { context.reject(['keyboard-interactive']); return; }
      context.prompt([{ prompt: 'Security answer: ', echo: false }], (answers) => {
        if (answers[0] !== password) { context.reject(['keyboard-interactive']); return; }
        context.prompt([{ prompt: 'Verification code: ', echo: false }], (answers) => {
          if (answers[0] === code) { authentications++; context.accept(); }
          else context.reject(['keyboard-interactive']);
        });
      });
      return;
    }
    if (context.method === 'password' && context.username === 'fixture' && context.password === password) {
      authentications++;
      context.accept();
    } else context.reject(['password']);
  });
  client.on('ready', () => {
    client.on('session', (accept) => {
      const session = accept();
      session.on('exec', (accept, reject, info) => {
        if (!info.command.startsWith('exec sh -c ')) { reject(); return; }
        const channel = accept();
        let channelClosed = false;
        const child = spawn('/bin/sh', ['-c', info.command], { stdio: ['pipe', 'pipe', 'pipe'] });
        let metadata = '';
        child.stdout.on('data', (data) => {
          metadata = (metadata + data.toString()).slice(-16384);
          const port = /"port":\s*(\d+)/.exec(metadata);
          if (port) ports.add(Number(port[1]));
        });
        channel.pipe(child.stdin);
        child.stdout.pipe(channel, { end: false });
        child.stderr.pipe(channel.stderr, { end: false });
        child.stdin.on('error', () => {});
        const cleanup = () => {
          channelClosed = true;
          child.stdout.unpipe(channel);
          child.stderr.unpipe(channel.stderr);
          channel.unpipe(child.stdin);
          child.stdin.end();
          cleanups.delete(cleanup);
        };
        cleanups.add(cleanup);
        channel.once('close', cleanup);
        child.on('exit', (code) => {
          if (!clientClosed && !channelClosed) { channel.exit(code ?? 1); channel.end(); }
        });
      });
    });
    client.on('tcpip', (accept, reject, info) => {
      if (info.destIP !== '127.0.0.1' || (!ports.has(info.destPort) && info.destPort !== server.address().port && info.destPort !== runtimePort)) { reject(); return; }
      const socket = createConnection(info.destPort, '127.0.0.1');
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.removeListener('error', reject);
        if (clientClosed) { socket.destroy(); return; }
        const channel = accept();
        let channelClosed = false;
        const cleanup = () => {
          channelClosed = true;
          socket.unpipe(channel);
          channel.unpipe(socket);
          socket.destroy();
          cleanups.delete(cleanup);
        };
        cleanups.add(cleanup);
        socket.pipe(channel, { end: false });
        channel.pipe(socket);
        socket.once('end', () => { if (!clientClosed && !channelClosed) channel.end(); });
        socket.on('error', () => { if (!clientClosed && !channelClosed) channel.close(); cleanup(); });
        channel.once('close', cleanup);
        channel.on('error', cleanup);
      });
    });
  });
});
await new Promise((resolve) => server.listen(Number(process.env.SSH_FIXTURE_PORT || 0), '127.0.0.1', resolve));
const port = server.address().port;
const publicKey = utils.parseKey(key).getPublicSSH().toString('base64');
await writeFile(infoPath, JSON.stringify({ port, password, code, passphrase, identityKey: identityKey.toString(),
  encryptedIdentityKey: encryptedIdentityKey.toString(), publicKey, runtimePort, runtimeToken }), { mode: 0o600 });
console.log(`SSH password fixture listening on 127.0.0.1:${port}`);
async function stop() {
  for (const client of clients) client.end();
  server.close();
  runtime.closeAllConnections();
  runtime.close();
  await unlink(infoPath).catch(() => {});
  console.log(`Successful fixture authentications: ${authentications}`);
}
const timer = setTimeout(() => void stop(), 15 * 60_000);
process.once('SIGINT', () => { clearTimeout(timer); void stop(); });
process.once('SIGTERM', () => { clearTimeout(timer); void stop(); });
