import assert from 'node:assert/strict';
import test from 'node:test';

import { desktopToolResult } from '../src/main/services/desktop-mcp/process/tool-result.ts';

test('desktop MCP text tool result keeps structured content for Pydantic AI', () => {
  const result = desktopToolResult('desktop_ping', {
    ok: true,
    message: 'pong',
  });

  assert.deepEqual(result, {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ ok: true, message: 'pong' }, null, 2),
      },
    ],
    structuredContent: {
      ok: true,
      message: 'pong',
    },
  });
});

test('desktop MCP screenshot result returns native MCP image content', () => {
  const imageData = Buffer.from('PNG-ish').toString('base64');
  const result = desktopToolResult('browser_screenshot', {
    browserId: 'browser-1',
    screenshot: {
      dataUrl: `data:image/png;base64,${imageData}`,
    },
  });

  assert.deepEqual(result, {
    content: [
      {
        type: 'text',
        text: 'Captured screenshot for browser tab browser-1.',
      },
      {
        type: 'image',
        data: imageData,
        mimeType: 'image/png',
      },
    ],
    structuredContent: {
      browserId: 'browser-1',
      mimeType: 'image/png',
    },
  });
});

test('desktop MCP screenshot result rejects non-image data URLs', () => {
  assert.throws(
    () => desktopToolResult('browser_screenshot', {
      browserId: 'browser-1',
      screenshot: {
        dataUrl: 'data:text/plain;base64,aGVsbG8=',
      },
    }),
    /non-image content/,
  );
});
