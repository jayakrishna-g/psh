import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { createDesktopMcpApp } from '../src/main/services/desktop-mcp/process/app.ts';

async function withServer(run: (base: string) => Promise<void>): Promise<void> {
  const app = createDesktopMcpApp();
  app.post('/mcp', (req, res) => {
    res.json({ bytes: JSON.stringify(req.body).length });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('an artifact_render request with a photo fits; a request for another host does not', async () => {
  await withServer(async (base) => {
    // A poster with one 1.2 MB photo as a data: URL, the size that used to be turned away.
    const assets = { 'assets/car.jpg': `data:image/jpeg;base64,${'A'.repeat(1_600_000)}` };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { arguments: { assets } } });

    const accepted = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(accepted.status, 200);
    assert.ok(((await accepted.json()) as { bytes: number }).bytes > 1_600_000);

    // DNS-rebinding protection, as the SDK's own app has it (fetch cannot set Host).
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = http.request(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', host: 'attacker.example' },
      });
      request.on('response', (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      request.on('error', reject);
      request.end('{}');
    });
    assert.equal(status, 403);
  });
});
