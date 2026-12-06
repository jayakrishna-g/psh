import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import * as pty from 'node-pty';
import { TerminalSshSessionRegistry } from '../src/main/ssh/terminal-session.js';
import { createRuntimeForward } from '../src/main/ssh/runtime-forward.js';
import type { SSHConnectionIdentity } from '../src/main/ssh/validation.js';

type LiveHost = SSHConnectionIdentity & { runtimeLockPath?: string };
const liveEnabled = process.env.CAIRNLY_RUN_SSH_LIVE === '1';
const hosts: LiveHost[] = JSON.parse(process.env.SSH_TEST_HOSTS || '[]');
if (liveEnabled && hosts.length === 0) throw new Error('SSH_TEST_HOSTS must configure at least one live host');

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

test('live OpenSSH sessions', { skip: !liveEnabled, timeout: 300_000 }, async (t) => {
  const registry = new TerminalSshSessionRegistry(() => ({ executable: process.env.TEST_SSH || 'ssh', spawn: pty.spawn }));
  t.after(() => registry.closeAll());
  for (const identity of hosts) {
    await t.test(String(identity.configAlias || identity.host), { timeout: 180_000 }, async (t) => {
      const session = registry.get(identity);
      t.after(() => registry.close(identity));
      await session.ready();
      assert.equal(registry.get({ ...identity }), session);
      assert.equal((await session.execute('printf connected')).stdout.toString(), 'connected');
      const input = randomBytes(5 * 1024 * 1024);
      const result = await session.execute('python3 -c "import hashlib,sys;print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())"', { input });
      assert.equal(result.stdout.toString().trim(), createHash('sha256').update(input).digest('hex'));
      const listing = await session.execute(`python3 -c ${quote('import os;print(os.path.isdir(os.path.expanduser("~")))')}`);
      assert.equal(listing.stdout.toString().trim(), 'True');
      const concurrent = await Promise.all(Array.from({ length: 20 }, (_, n) => session.execute(`printf command-${n}`)));
      assert.deepEqual(concurrent.map((item) => item.stdout.toString()), Array.from({ length: 20 }, (_, n) => `command-${n}`));

      // Consume slowly through the production streaming path, rather than
      // proving only buffered output. Backpressure must preserve every byte.
      const output = new PassThrough({ highWaterMark: 1024 });
      const streamed = session.execute('cat', { input, output });
      const digest = createHash('sha256');
      let streamedBytes = 0;
      for await (const chunk of output) {
        digest.update(chunk);
        streamedBytes += chunk.length;
        await new Promise(resolve => setTimeout(resolve, 1));
      }
      assert.equal((await streamed).exitCode, 0);
      assert.equal(streamedBytes, input.length);
      assert.equal(digest.digest('hex'), createHash('sha256').update(input).digest('hex'));

      const controller = new AbortController();
      const cancelledOutput = new PassThrough();
      const cancelled = assert.rejects(session.execute('printf started; sleep 30', {
        output: cancelledOutput, signal: controller.signal,
      }), /cancelled/i);
      await once(cancelledOutput, 'data');
      controller.abort();
      await cancelled;
      assert.equal(cancelledOutput.destroyed, true);
      await assert.rejects(session.execute('sleep 30', { timeoutMs: 100 }), /timed out/i);
      assert.equal((await session.execute('printf recovered')).stdout.toString(), 'recovered');
      assert.ok(!session.replay.includes('"token"'));

      if (identity.runtimeLockPath) {
        const lockCommand = `python3 -c ${quote(`import json; d=json.load(open(${JSON.stringify(identity.runtimeLockPath)})); print(json.dumps({k:d.get(k) for k in ('port','token')}))`)}`;
        const lock = JSON.parse((await session.execute(lockCommand)).stdout.toString()) as { port: number; token: string };
        assert.ok(Number.isSafeInteger(lock.port) && lock.port > 0 && lock.token);
        const forward = await createRuntimeForward(session, lock.port);
        t.after(() => forward.close());
        const baseUrl = `http://127.0.0.1:${forward.localPort}`;
        const request = async (path: string): Promise<unknown> => {
          const response = await fetch(`${baseUrl}${path}`, {
            headers: { Authorization: `Bearer ${lock.token}` }, signal: AbortSignal.timeout(15_000),
          });
          assert.equal(response.status, 200, `${path}: HTTP ${response.status}`);
          return response.json();
        };
        await request('/health');
        const workspaces = await request('/api/workspaces') as Array<{ workspace_id: string }>;
        assert.ok(workspaces.length > 0);
        for (let n = 0; n < 10; n++) {
          await request(`/api/workspaces/${encodeURIComponent(workspaces[0].workspace_id)}/chats?limit=30`);
        }
        const ws = new WebSocket(`${baseUrl.replace(/^http:/, 'ws:')}/socket.io/?EIO=4&transport=websocket`);
        t.after(() => ws.close());
        let authenticated = false;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Runtime WebSocket heartbeat timed out')), 40_000);
          ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Runtime WebSocket failed')); });
          ws.addEventListener('message', (event) => {
            const data = String(event.data);
            if (data.startsWith('0')) ws.send(`40${JSON.stringify({ token: lock.token })}`);
            else if (data.startsWith('40')) authenticated = true;
            else if (data === '2') { ws.send('3'); clearTimeout(timer); resolve(); }
            else if (data.startsWith('44')) { clearTimeout(timer); reject(new Error('Runtime WebSocket authentication failed')); }
          });
        });
        assert.ok(authenticated);
        ws.close();
        await forward.close();
      }

      let previous = session;
      for (let cycle = 0; cycle < 6; cycle++) {
        registry.close(identity);
        await previous.closeAndWait();
        const reconnected = registry.get(identity);
        assert.notEqual(reconnected, previous);
        await reconnected.ready();
        const results = await Promise.all(Array.from({ length: 5 }, () => reconnected.execute('printf reconnected')));
        assert.ok(results.every(result => result.stdout.toString() === 'reconnected'));
        assert.equal(reconnected.listenerCount('ready'), 0);
        assert.equal(reconnected.listenerCount('closed'), 0);
        previous = reconnected;
      }
      t.diagnostic('Verified 5 MiB backpressured stream, 20 concurrent commands, cancellation/deadline and six native reconnect cycles');
    });
  }
});
