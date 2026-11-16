import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';

import { HostRelayManager } from '../src/main/ssh/host-relay.ts';

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

async function close(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test('host relay keeps one public URL while its upstream changes', async () => {
  const relay = new HostRelayManager();
  const endpoint = await relay.ensure('host-a');
  assert.deepEqual(await relay.ensure('host-a'), endpoint);

  const unavailable = await fetch(`${endpoint.runtimeUrl}/health`);
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: 'remote_runtime_reconnecting' });

  const first = http.createServer((_request, response) => response.end('first'));
  const firstPort = await listen(first);
  relay.setUpstream('host-a', firstPort);
  assert.equal(await (await fetch(`${endpoint.runtimeUrl}/health`)).text(), 'first');

  const second = http.createServer((_request, response) => response.end('second'));
  const secondPort = await listen(second);
  relay.setUpstream('host-a', secondPort);
  assert.equal(await (await fetch(`${endpoint.runtimeUrl}/health`)).text(), 'second');
  assert.equal(relay.getRuntimeUrl('host-a'), endpoint.runtimeUrl);

  await relay.release('host-a');
  await Promise.all([close(first), close(second)]);
});

test('host relay forwards WebSocket upgrade handshakes', async () => {
  const upstream = http.createServer();
  upstream.on('upgrade', (_request, socket) => {
    socket.end(
      'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Connection: Upgrade\r\n'
        + 'Upgrade: websocket\r\n'
        + '\r\n',
    );
  });
  const upstreamPort = await listen(upstream);
  const relay = new HostRelayManager();
  const endpoint = await relay.ensure('host-ws');
  relay.setUpstream('host-ws', upstreamPort);

  const response = await new Promise<string>((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: endpoint.localPort });
    let received = '';
    socket.on('connect', () => {
      socket.write(
        'GET /socket.io/?transport=websocket HTTP/1.1\r\n'
          + `Host: 127.0.0.1:${endpoint.localPort}\r\n`
          + 'Connection: Upgrade\r\n'
          + 'Upgrade: websocket\r\n'
          + '\r\n',
      );
    });
    socket.on('data', (chunk) => {
      received += chunk.toString();
    });
    socket.on('end', () => resolve(received));
    socket.on('error', reject);
  });

  assert.match(response, /^HTTP\/1\.1 101 Switching Protocols/);
  await relay.release('host-ws');
  await close(upstream);
});

test('host relay survives a downstream disconnect during WebSocket upgrade', async () => {
  const upstream = http.createServer((_request, response) => response.end('healthy'));
  upstream.on('upgrade', (_request, socket) => {
    // The relay may reset the mock upstream when its downstream disappears.
    socket.on('error', (error: NodeJS.ErrnoException) => assert.equal(error.code, 'ECONNRESET'));
    setTimeout(() => {
      socket.end(
        'HTTP/1.1 101 Switching Protocols\r\n'
          + 'Connection: Upgrade\r\n'
          + 'Upgrade: websocket\r\n'
          + '\r\n',
      );
    }, 25);
  });
  const upstreamPort = await listen(upstream);
  const relay = new HostRelayManager();
  const endpoint = await relay.ensure('host-aborted-ws');
  relay.setUpstream('host-aborted-ws', upstreamPort);

  await new Promise<void>((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: endpoint.localPort });
    socket.once('connect', () => {
      socket.write(
        'GET /socket.io/?transport=websocket HTTP/1.1\r\n'
          + `Host: 127.0.0.1:${endpoint.localPort}\r\n`
          + 'Connection: Upgrade\r\n'
          + 'Upgrade: websocket\r\n'
          + '\r\n',
      );
      socket.resetAndDestroy();
      resolve();
    });
    socket.once('error', reject);
  });

  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.equal(await (await fetch(`${endpoint.runtimeUrl}/health`)).text(), 'healthy');

  await relay.release('host-aborted-ws');
  await close(upstream);
});
