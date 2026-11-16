import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createConnection, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createRuntimeForward } from '../src/main/ssh/runtime-forward.js';

test('runtime forwarding carries HTTP over an existing session and closes active sockets', async (t) => {
  const remote = createServer((request, response) => { response.end(request.headers.authorization); });
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  t.after(() => new Promise<void>((resolve) => remote.close(() => resolve())));
  let channels = 0;
  const port = (remote.address() as AddressInfo).port;
  const forward = await createRuntimeForward({ openSocket: async (requestedPort) => {
    assert.equal(requestedPort, port);
    channels++;
    const socket = createConnection(port, '127.0.0.1');
    await once(socket, 'connect');
    return socket;
  } }, port);
  assert.equal(channels, 0);
  const response = await fetch(`http://127.0.0.1:${forward.localPort}/health`, { headers: { Authorization: 'Bearer scoped-runtime-token' } });
  assert.equal(await response.text(), 'Bearer scoped-runtime-token');
  assert.equal(channels, 1);
  await forward.close();
  await assert.rejects(fetch(`http://127.0.0.1:${forward.localPort}/health`));
});
