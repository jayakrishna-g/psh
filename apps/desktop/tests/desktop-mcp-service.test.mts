import assert from 'node:assert/strict';
import test from 'node:test';

import { DesktopMcpToolRouter } from '../src/main/services/desktop-mcp/DesktopMcpToolRouter.ts';
import type { ChatBrowserSurface } from '../src/shared/browser-surface-types.ts';

function browserSurface(patch: Partial<ChatBrowserSurface> = {}): ChatBrowserSurface {
  return {
    browserId: 'browser-1',
    surfaceId: 'browser-1',
    paneId: 'pane-1',
    workspaceId: 'workspace-1',
    chatId: 'chat-1',
    url: 'https://example.com',
    loadingState: 'idle',
    canGoBack: false,
    canGoForward: false,
    error: null,
    ...patch,
  };
}

/**
 * The router runs every tab-targeting tool inside `runAgentAction`, which flags
 * the tab as agent-driven for the call's duration. A fake browser service must
 * carry that through or the tool underneath never runs at all.
 */
function browsersFake(impl: object) {
  return {
    async runAgentAction<T>(_browserId: string, action: () => Promise<T>): Promise<T> {
      return await action();
    },
    ...impl,
  } as never;
}

test('desktop MCP router exposes proof tools', async () => {
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({}),
  });

  assert.deepEqual(await router.call('desktop_ping', {}, {}), {
    ok: true,
    message: 'pong',
  });
  assert.deepEqual(await router.call('desktop_echo', { message: 'hello' }, {}), {
    message: 'hello',
  });
});

test('desktop MCP router aborts active operations for a chat context', async () => {
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({}),
  });

  const pending = router.call('desktop_sleep', { ms: 30_000 }, {
    workspaceId: 'workspace-1',
    chatId: 'chat-1',
  });

  assert.equal(router.cancel({ chatId: 'chat-1' }), 1);
  await assert.rejects(pending, /cancelled/);
});

test('desktop MCP router lists browser tabs scoped by chat context', async () => {
  const calls: string[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      listByChat(chatId: string) {
        calls.push(chatId);
        return [browserSurface({ chatId })];
      },
      listAll() {
        return [browserSurface({ browserId: 'browser-all' })];
      },
    }),
  });

  const result = await router.call('browser_list_tabs', {}, { chatId: 'chat-context' });

  assert.deepEqual(calls, ['chat-context']);
  assert.deepEqual(result, {
    tabs: [
      {
        browserId: 'browser-1',
        surfaceId: 'browser-1',
        paneId: 'pane-1',
        workspaceId: 'workspace-1',
        chatId: 'chat-context',
        url: 'https://example.com',
        title: null,
        favicon: null,
        loadingState: 'idle',
        canGoBack: false,
        canGoForward: false,
        error: null,
      },
    ],
  });
});

test('desktop MCP router opens browser tabs in the background through the browser service', async () => {
  const requests: unknown[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      async openVisible(request: unknown) {
        requests.push(request);
        return browserSurface({
          browserId: 'browser-opened',
          surfaceId: 'browser-opened',
          url: 'https://cairnly.dev',
        });
      },
    }),
  });

  const result = await router.call(
    'browser_open_tab',
    { url: 'https://cairnly.dev' },
    { workspaceId: 'workspace-context', chatId: 'chat-context' },
  );

  assert.deepEqual(requests, [
    {
      workspaceId: 'workspace-context',
      chatId: 'chat-context',
      url: 'https://cairnly.dev',
    },
  ]);
  assert.deepEqual(result, {
    tab: {
      browserId: 'browser-opened',
      surfaceId: 'browser-opened',
      paneId: 'pane-1',
      workspaceId: 'workspace-1',
      chatId: 'chat-1',
      url: 'https://cairnly.dev',
      title: null,
      favicon: null,
      loadingState: 'idle',
      canGoBack: false,
      canGoForward: false,
      error: null,
    },
  });
});

test('desktop MCP router snapshots browser tabs through the browser service', async () => {
  const requests: unknown[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      async snapshotAccessibility(browserId: string, maxNodes?: number) {
        requests.push({ browserId, maxNodes });
        return {
          browserId,
          url: 'https://example.com',
          title: 'Example',
          nodes: [
            {
              nodeId: '1',
              role: 'RootWebArea',
              name: 'Example',
            },
          ],
        };
      },
    }),
  });

  const result = await router.call(
    'browser_snapshot',
    { browserId: 'browser-1', maxNodes: 25 },
    { workspaceId: 'workspace-context', chatId: 'chat-context' },
  );

  assert.deepEqual(requests, [{ browserId: 'browser-1', maxNodes: 25 }]);
  assert.deepEqual(result, {
    snapshot: {
      browserId: 'browser-1',
      url: 'https://example.com',
      title: 'Example',
      nodes: [
        {
          nodeId: '1',
          role: 'RootWebArea',
          name: 'Example',
        },
      ],
    },
  });
});

test('desktop MCP router flags the tab as agent-driven for the span of a tool call', async () => {
  const events: string[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: {
      async runAgentAction<T>(browserId: string, action: () => Promise<T>): Promise<T> {
        events.push(`begin:${browserId}`);
        try {
          return await action();
        } finally {
          events.push(`end:${browserId}`);
        }
      },
      async click() {
        events.push('click');
        return true;
      },
      listByChat() {
        events.push('list');
        return [];
      },
    } as never,
  });

  await router.call('browser_click', { browserId: 'browser-1', x: 1, y: 2 }, {});
  // The flag brackets the action: it goes up before the tool runs and comes back
  // down after it settles, so the ring cannot outlive the work.
  assert.deepEqual(events, ['begin:browser-1', 'click', 'end:browser-1']);

  // Tools that target no existing tab have nothing to flag.
  events.length = 0;
  await router.call('browser_list_tabs', {}, { chatId: 'chat-1' });
  assert.deepEqual(events, ['list']);
});

test('desktop MCP router clears the agent-driven flag when a tool call throws', async () => {
  const events: string[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: {
      async runAgentAction<T>(browserId: string, action: () => Promise<T>): Promise<T> {
        events.push(`begin:${browserId}`);
        try {
          return await action();
        } finally {
          events.push(`end:${browserId}`);
        }
      },
      async click() {
        throw new Error('click failed');
      },
    } as never,
  });

  await assert.rejects(
    router.call('browser_click', { browserId: 'browser-1', x: 1, y: 2 }, {}),
    /click failed/,
  );
  // A failed tool call must not strand the tab looking agent-driven forever.
  assert.deepEqual(events, ['begin:browser-1', 'end:browser-1']);
});

test('desktop MCP router drives browser tab actions through the browser service', async () => {
  const calls: unknown[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      async navigate(request: unknown) {
        calls.push({ type: 'navigate', request });
        return browserSurface({ url: 'https://example.org' });
      },
      async click(request: unknown) {
        calls.push({ type: 'click', request });
        return true;
      },
      async typeText(request: unknown) {
        calls.push({ type: 'type', request });
        return true;
      },
      async scroll(request: unknown) {
        calls.push({ type: 'scroll', request });
        return true;
      },
      async pressKey(request: unknown) {
        calls.push({ type: 'press', request });
        return true;
      },
      async waitForText(request: unknown) {
        const { signal, ...rest } = request as Record<string, unknown>;
        calls.push({ type: 'wait', request: rest, hasSignal: Boolean(signal) });
        return {
          browserId: 'browser-1',
          text: 'Ready',
          found: true,
          elapsedMs: 15,
        };
      },
    }),
  });

  assert.deepEqual(
    await router.call('browser_navigate', {
      browserId: 'browser-1',
      url: 'https://example.org',
    }, {}),
    {
      tab: {
        browserId: 'browser-1',
        surfaceId: 'browser-1',
        paneId: 'pane-1',
        workspaceId: 'workspace-1',
        chatId: 'chat-1',
        url: 'https://example.org',
        title: null,
        favicon: null,
        loadingState: 'idle',
        canGoBack: false,
        canGoForward: false,
        error: null,
      },
    },
  );
  assert.deepEqual(
    await router.call('browser_click', { browserId: 'browser-1', x: 42, y: 24 }, {}),
    {
      browserId: 'browser-1',
      clicked: true,
    },
  );
  assert.deepEqual(
    await router.call('browser_click', { browserId: 'browser-1', ref: '99' }, {}),
    {
      browserId: 'browser-1',
      clicked: true,
    },
  );
  assert.deepEqual(
    await router.call('browser_type', { browserId: 'browser-1', text: 'hello' }, {}),
    {
      browserId: 'browser-1',
      typed: true,
    },
  );
  assert.deepEqual(
    await router.call('browser_scroll', { browserId: 'browser-1', deltaY: 600 }, {}),
    {
      browserId: 'browser-1',
      scrolled: true,
    },
  );
  assert.deepEqual(
    await router.call('browser_press_key', { browserId: 'browser-1', key: 'Enter' }, {}),
    {
      browserId: 'browser-1',
      pressed: true,
    },
  );
  assert.deepEqual(
    await router.call('browser_wait_for', {
      browserId: 'browser-1',
      text: 'Ready',
      timeoutMs: 1000,
    }, {}),
    {
      browserId: 'browser-1',
      text: 'Ready',
      found: true,
      elapsedMs: 15,
    },
  );

  assert.deepEqual(calls, [
    {
      type: 'navigate',
      request: {
        browserId: 'browser-1',
        url: 'https://example.org',
      },
    },
    {
      type: 'click',
      request: {
        browserId: 'browser-1',
        ref: undefined,
        x: 42,
        y: 24,
      },
    },
    {
      type: 'click',
      request: {
        browserId: 'browser-1',
        ref: '99',
        x: undefined,
        y: undefined,
      },
    },
    {
      type: 'type',
      request: {
        browserId: 'browser-1',
        text: 'hello',
        ref: undefined,
      },
    },
    {
      type: 'scroll',
      request: {
        browserId: 'browser-1',
        ref: undefined,
        deltaX: undefined,
        deltaY: 600,
      },
    },
    {
      type: 'press',
      request: {
        browserId: 'browser-1',
        key: 'Enter',
      },
    },
    {
      type: 'wait',
      request: {
        browserId: 'browser-1',
        text: 'Ready',
        timeoutMs: 1000,
      },
      hasSignal: true,
    },
  ]);
});

test('desktop MCP router captures browser screenshots through the browser service', async () => {
  const requests: string[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      async captureScreenshot(browserId: string) {
        requests.push(browserId);
        return {
          dataUrl: 'data:image/png;base64,cG5n',
          width: 12,
          height: 8,
        };
      },
    }),
  });

  const result = await router.call('browser_screenshot', { browserId: 'browser-1' }, {});

  assert.deepEqual(requests, ['browser-1']);
  assert.deepEqual(result, {
    browserId: 'browser-1',
    screenshot: {
      dataUrl: 'data:image/png;base64,cG5n',
      width: 12,
      height: 8,
    },
  });
});

// ── Element queries ─────────────────────────────────────────────────────────
//
// These replace the reason an agent would otherwise want arbitrary JS in the
// page: locating things and reading their fields. The router's job is to pass
// the caller's arguments through faithfully and to fail loudly on an unknown
// tab, so that is what these pin.

test('browser_find passes text search options through', async () => {
  const requests: unknown[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      async findElements(request: unknown) {
        requests.push(request);
        return {
          browserId: 'browser-1',
          url: 'https://example.com',
          matches: [{ ref: '42', tag: 'button', text: 'Sign in' }],
          truncated: false,
        };
      },
    }),
  });

  const result = await router.call(
    'browser_find',
    { browserId: 'browser-1', text: 'Sign in', exact: true, limit: 5 },
    { workspaceId: 'workspace-context', chatId: 'chat-context' },
  );

  assert.deepEqual(requests, [{
    browserId: 'browser-1',
    text: 'Sign in',
    exact: true,
    limit: 5,
  }]);
  // A match carries a ref, so the agent can click it without ever handling
  // coordinates.
  assert.deepEqual(result, {
    browserId: 'browser-1',
    url: 'https://example.com',
    matches: [{ ref: '42', tag: 'button', text: 'Sign in' }],
    truncated: false,
  });
});

test('browser_find omits options the caller did not set', async () => {
  const requests: unknown[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      async findElements(request: unknown) {
        requests.push(request);
        return { browserId: 'browser-1', url: 'u', matches: [], truncated: false };
      },
    }),
  });

  await router.call(
    'browser_find',
    { browserId: 'browser-1', text: 'Submit' },
    { workspaceId: 'workspace-context', chatId: 'chat-context' },
  );

  assert.deepEqual(requests, [{
    browserId: 'browser-1',
    text: 'Submit',
    exact: undefined,
    limit: undefined,
  }]);
});

test('browser_query passes the selector through', async () => {
  const requests: unknown[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      async queryElements(request: unknown) {
        requests.push(request);
        return {
          browserId: 'browser-1',
          url: 'https://example.com',
          matches: [{ ref: '7', tag: 'input', attributes: { name: 'email' } }],
          truncated: true,
        };
      },
    }),
  });

  const result = await router.call(
    'browser_query',
    { browserId: 'browser-1', selector: 'form input', limit: 2 },
    { workspaceId: 'workspace-context', chatId: 'chat-context' },
  );

  assert.deepEqual(requests, [{ browserId: 'browser-1', selector: 'form input', limit: 2 }]);
  assert.equal((result as { truncated: boolean }).truncated, true);
});

test('element queries fail loudly when the tab is gone', async () => {
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      async findElements() { return null; },
      async queryElements() { return null; },
    }),
  });
  const context = { workspaceId: 'workspace-context', chatId: 'chat-context' };

  await assert.rejects(
    () => router.call('browser_find', { browserId: 'gone', text: 'x' }, context),
    /Browser tab not found: gone/,
  );
  await assert.rejects(
    () => router.call('browser_query', { browserId: 'gone', selector: 'a' }, context),
    /Browser tab not found: gone/,
  );
});

test('browser_snapshot forwards the role filter', async () => {
  const calls: unknown[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      async snapshotAccessibility(browserId: string, maxNodes?: number, filterRole?: string) {
        calls.push({ browserId, maxNodes, filterRole });
        return { browserId, url: 'https://example.com', nodes: [] };
      },
    }),
  });

  await router.call(
    'browser_snapshot',
    { browserId: 'browser-1', maxNodes: 10, filterRole: 'button' },
    { workspaceId: 'workspace-context', chatId: 'chat-context' },
  );

  assert.deepEqual(calls, [{ browserId: 'browser-1', maxNodes: 10, filterRole: 'button' }]);
});

// ── Dialogs, forms, history, viewport ───────────────────────────────────────

test('browser_handle_dialog forwards the policy and reports whether it applied', async () => {
  const calls: unknown[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      async handleDialog(request: unknown) {
        calls.push(request);
        return { browserId: 'browser-1', applied: false, accept: true };
      },
    }),
  });

  const result = await router.call(
    'browser_handle_dialog',
    { browserId: 'browser-1', accept: true, promptText: 'Ada' },
    { workspaceId: 'workspace-context', chatId: 'chat-context' },
  );

  assert.deepEqual(calls, [{ browserId: 'browser-1', accept: true, promptText: 'Ada' }]);
  // `applied: false` means the page had no shim yet — say so rather than imply
  // the policy took effect.
  assert.deepEqual(result, { browserId: 'browser-1', applied: false, accept: true });
});

test('browser_handle_dialog defaults to dismissing', async () => {
  const calls: Array<{ accept: boolean }> = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      async handleDialog(request: { accept: boolean }) {
        calls.push(request);
        return { browserId: 'browser-1', applied: true, accept: request.accept };
      },
    }),
  });

  await router.call(
    'browser_handle_dialog',
    { browserId: 'browser-1' },
    { workspaceId: 'workspace-context', chatId: 'chat-context' },
  );

  assert.equal(calls[0]?.accept, false);
});

test('browser_select_option requires at least one value', async () => {
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({ async selectOption() { return true; } }),
  });

  await assert.rejects(
    () => router.call(
      'browser_select_option',
      { browserId: 'browser-1', ref: '5', values: [] },
      { workspaceId: 'w', chatId: 'c' },
    ),
    /at least one value/,
  );
});

test('browser_fill_form passes fields through and returns per-field outcome', async () => {
  const calls: unknown[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      async fillForm(request: unknown) {
        calls.push(request);
        return { browserId: 'browser-1', filled: 1, failed: ['9'] };
      },
    }),
  });

  const result = await router.call(
    'browser_fill_form',
    {
      browserId: 'browser-1',
      fields: [{ ref: '5', value: 'ada@example.com' }, { ref: '9', value: 'x' }],
    },
    { workspaceId: 'w', chatId: 'c' },
  );

  assert.deepEqual(calls, [{
    browserId: 'browser-1',
    fields: [{ ref: '5', value: 'ada@example.com' }, { ref: '9', value: 'x' }],
  }]);
  // One stale ref must not lose the fields that did apply.
  assert.deepEqual(result, { browserId: 'browser-1', filled: 1, failed: ['9'] });
});

test('browser_fill_form ignores malformed fields and rejects when none remain', async () => {
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({ async fillForm() { return null; } }),
  });

  await assert.rejects(
    () => router.call(
      'browser_fill_form',
      { browserId: 'browser-1', fields: [{ ref: '', value: 'a' }, { nope: true }] },
      { workspaceId: 'w', chatId: 'c' },
    ),
    /at least one field/,
  );
});

test('browser_resize requires both dimensions', async () => {
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({ async resizeViewport() { return true; } }),
  });

  await assert.rejects(
    () => router.call(
      'browser_resize',
      { browserId: 'browser-1', width: 390 },
      { workspaceId: 'w', chatId: 'c' },
    ),
    /both width and height/,
  );
});

test('history tools drive back and forward through the browser service', async () => {
  const calls: string[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      goBack(browserId: string) { calls.push(`back:${browserId}`); return browserSurface(); },
      goForward(browserId: string) { calls.push(`forward:${browserId}`); return browserSurface(); },
    }),
  });
  const context = { workspaceId: 'w', chatId: 'c' };

  await router.call('browser_navigate_back', { browserId: 'browser-1' }, context);
  await router.call('browser_navigate_forward', { browserId: 'browser-1' }, context);

  assert.deepEqual(calls, ['back:browser-1', 'forward:browser-1']);
});

// ── Web-development diagnostics ─────────────────────────────────────────────
//
// Console, network and inspect answer "why is this page wrong", so the router
// contract that matters is that filters reach the service unaltered and that a
// stale ref fails with something the model can act on.

test('browser_console_messages passes the level filter and limit through', async () => {
  const requests: unknown[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      consoleMessages(request: unknown) {
        requests.push(request);
        return {
          browserId: 'browser-1',
          url: 'https://example.com',
          entries: [{ level: 'error', text: 'boom', at: 1 }],
          dropped: 12,
        };
      },
    }),
  });

  const result = await router.call(
    'browser_console_messages',
    { browserId: 'browser-1', level: 'error', limit: 10 },
    { workspaceId: 'w', chatId: 'c' },
  );

  assert.deepEqual(requests, [{ browserId: 'browser-1', level: 'error', limit: 10 }]);
  // The drop count is part of the answer, not bookkeeping: it tells the model it
  // is looking at a tail and should narrow the filter.
  assert.deepEqual(result, {
    browserId: 'browser-1',
    url: 'https://example.com',
    entries: [{ level: 'error', text: 'boom', at: 1 }],
    dropped: 12,
  });
});

test('browser_network_requests passes problemsOnly through', async () => {
  const requests: unknown[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      networkRequests(request: unknown) {
        requests.push(request);
        return { browserId: 'browser-1', url: 'https://example.com', requests: [], dropped: 0 };
      },
    }),
  });

  await router.call(
    'browser_network_requests',
    { browserId: 'browser-1', problemsOnly: true },
    { workspaceId: 'w', chatId: 'c' },
  );

  assert.deepEqual(requests, [{
    browserId: 'browser-1',
    problemsOnly: true,
    limit: undefined,
  }]);
});

test('diagnostics tools reject an unknown tab rather than reporting an empty page', async () => {
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      consoleMessages() { return null; },
      networkRequests() { return null; },
    }),
  });
  const context = { workspaceId: 'w', chatId: 'c' };

  // A silent empty result would read as "the page is clean", which is the one
  // wrong answer here.
  await assert.rejects(
    () => router.call('browser_console_messages', { browserId: 'gone' }, context),
    /not found/,
  );
  await assert.rejects(
    () => router.call('browser_network_requests', { browserId: 'gone' }, context),
    /not found/,
  );
});

test('browser_inspect_element returns styles and geometry for a ref', async () => {
  const requests: unknown[] = [];
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({
      async inspectElement(request: unknown) {
        requests.push(request);
        return {
          browserId: 'browser-1',
          ref: '42',
          tag: 'div',
          box: { x: 0, y: 0, width: 200, height: 0 },
          styles: { display: 'flex' },
          overflowing: true,
          visible: false,
        };
      },
    }),
  });

  const result = await router.call(
    'browser_inspect_element',
    { browserId: 'browser-1', ref: '42' },
    { workspaceId: 'w', chatId: 'c' },
  );

  assert.deepEqual(requests, [{ browserId: 'browser-1', ref: '42' }]);
  assert.equal((result as { visible: boolean }).visible, false);
  assert.equal((result as { overflowing: boolean }).overflowing, true);
});

test('browser_inspect_element points at a stale ref when the element is gone', async () => {
  const router = new DesktopMcpToolRouter({
    browsers: browsersFake({ async inspectElement() { return null; } }),
  });

  await assert.rejects(
    () => router.call(
      'browser_inspect_element',
      { browserId: 'browser-1', ref: '999' },
      { workspaceId: 'w', chatId: 'c' },
    ),
    // The recovery is "take a fresh snapshot", so the message has to say so.
    /stale/,
  );
});
