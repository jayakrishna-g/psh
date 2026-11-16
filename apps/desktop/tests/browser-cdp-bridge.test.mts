import assert from 'node:assert/strict';
import test from 'node:test';

import { BrowserCdpBridge } from '../src/main/services/browser/BrowserCdpBridge.ts';

test('browser CDP bridge attaches once and sends commands', async () => {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  let attached = false;
  let attachCount = 0;
  const bridge = new BrowserCdpBridge();
  const webContents = {
    isDestroyed: () => false,
    debugger: {
      attach(version?: string) {
        assert.equal(version, '1.3');
        attached = true;
        attachCount += 1;
      },
      detach() {
        attached = false;
      },
      isAttached: () => attached,
      async sendCommand(method: string, params?: Record<string, unknown>) {
        calls.push({ method, params });
        return { ok: true };
      },
    },
  };

  assert.deepEqual(await bridge.sendCommand(webContents, 'Runtime.evaluate', { expression: '1 + 1' }), {
    ok: true,
  });
  assert.deepEqual(await bridge.sendCommand(webContents, 'Accessibility.getFullAXTree'), {
    ok: true,
  });

  assert.equal(attachCount, 1);
  assert.deepEqual(calls, [
    { method: 'Runtime.evaluate', params: { expression: '1 + 1' } },
    { method: 'Accessibility.getFullAXTree', params: {} },
  ]);
});

test('browser CDP bridge refuses destroyed webContents', async () => {
  const bridge = new BrowserCdpBridge();
  const webContents = {
    isDestroyed: () => true,
    debugger: {
      attach() {},
      detach() {},
      isAttached: () => false,
      async sendCommand() {
        return {};
      },
    },
  };

  await assert.rejects(
    () => bridge.sendCommand(webContents, 'Runtime.evaluate'),
    /destroyed/,
  );
});
