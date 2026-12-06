import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod/v4';
import type {
  DesktopMcpCancelResponse,
  DesktopMcpContext,
  DesktopMcpParentMessage,
  DesktopMcpToolName,
  DesktopMcpToolResponse,
} from '../../../../shared/desktop-mcp-types.js';
import {
  DESKTOP_MCP_CANCEL_PATH,
  DESKTOP_MCP_PATH,
  DESKTOP_MCP_SERVER_NAME,
  CAIRNLY_DESKTOP_MCP_HOST_ENV,
  CAIRNLY_DESKTOP_MCP_PORT_ENV,
  CAIRNLY_DESKTOP_MCP_TOKEN_ENV,
} from '../../../../shared/desktop-mcp-types.js';
import { isRecord } from '../../../../shared/object-guards.js';
import { createDesktopMcpApp } from './app.js';
import { desktopToolResult } from './tool-result.js';

const host = process.env[CAIRNLY_DESKTOP_MCP_HOST_ENV] || '127.0.0.1';
const token = process.env[CAIRNLY_DESKTOP_MCP_TOKEN_ENV] || '';
const port = Number(process.env[CAIRNLY_DESKTOP_MCP_PORT_ENV] || '0');

if (!token) {
  throw new Error(`${CAIRNLY_DESKTOP_MCP_TOKEN_ENV} is required.`);
}
if (!Number.isInteger(port) || port <= 0) {
  throw new Error(`${CAIRNLY_DESKTOP_MCP_PORT_ENV} must be a positive integer.`);
}

const pendingTools = new Map<string, {
  resolve: (response: DesktopMcpToolResponse) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}>();
const pendingCancels = new Map<string, {
  resolve: (response: DesktopMcpCancelResponse) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}>();

process.on('message', (message: DesktopMcpParentMessage) => {
  if (isToolResponse(message)) {
    const request = pendingTools.get(message.requestId);
    if (!request) return;
    clearTimeout(request.timer);
    pendingTools.delete(message.requestId);
    request.resolve(message);
    return;
  }
  if (isCancelResponse(message)) {
    const request = pendingCancels.get(message.requestId);
    if (!request) return;
    clearTimeout(request.timer);
    pendingCancels.delete(message.requestId);
    request.resolve(message);
  }
});

const app = createDesktopMcpApp();

app.use((req, res, next) => {
  if (req.ip && !isLoopbackAddress(req.ip)) {
    res.status(403).json({ error: 'Desktop MCP only accepts loopback clients.' });
    return;
  }
  if (req.header('authorization') !== `Bearer ${token}`) {
    res.status(401).json({ error: 'Unauthorized desktop MCP request.' });
    return;
  }
  next();
});

app.post(DESKTOP_MCP_PATH, async (req, res) => {
  const context = requestContext(req);
  const server = createServer(context);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  // Register cleanup BEFORE handling the request: for a non-streaming JSON-RPC
  // POST (or a client that aborts mid-call) the response can already be closed
  // by the time `handleRequest` resolves, so a listener attached afterwards
  // would never fire and the per-request server/transport would leak.
  let closed = false;
  const closeOnce = (): void => {
    if (closed) return;
    closed = true;
    void transport.close();
    void server.close();
  };
  res.on('close', closeOnce);
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    closeOnce();
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
        id: null,
      });
    }
  }
});

app.post(DESKTOP_MCP_CANCEL_PATH, async (req, res) => {
  try {
    const response = await cancelDesktop(requestContext(req));
    res.json({
      ok: true,
      abortedCount: response.abortedCount,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

app.get(DESKTOP_MCP_PATH, (_req, res) => {
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed.' },
    id: null,
  });
});

app.delete(DESKTOP_MCP_PATH, (_req, res) => {
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed.' },
    id: null,
  });
});

const httpServer = app.listen(port, host, () => {
  const url = `http://${host}:${port}${DESKTOP_MCP_PATH}`;
  process.send?.({ type: 'ready', url });
});

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('disconnect', shutdown);

function createServer(context: DesktopMcpContext): McpServer {
  const server = new McpServer({
    name: DESKTOP_MCP_SERVER_NAME,
    version: '0.1.0',
  });

  server.registerTool('desktop_ping', {
    title: 'Desktop Ping',
    description: 'Checks that the desktop MCP host is reachable.',
    inputSchema: {},
  }, async () => callDesktopTool('desktop_ping', {}, context));

  server.registerTool('desktop_echo', {
    title: 'Desktop Echo',
    description: 'Echoes a string through the desktop MCP host.',
    inputSchema: {
      message: z.string().optional().describe('Message to echo.'),
    },
  }, async (input) => callDesktopTool('desktop_echo', input, context));

  server.registerTool('desktop_sleep', {
    title: 'Desktop Sleep',
    description: 'Sleeps for cancellation and responsiveness testing.',
    inputSchema: {
      ms: z.number().min(0).max(30_000).default(1000).describe('Sleep duration in milliseconds.'),
    },
  }, async (input) => callDesktopTool('desktop_sleep', input, context));

  server.registerTool('browser_list_tabs', {
    title: 'List Browser Tabs',
    description: 'Lists desktop browser tabs visible to the current chat context.',
    inputSchema: {},
  }, async (input) => callDesktopTool('browser_list_tabs', input, context));

  // No pane/chat argument by design: the tab opens in the pane hosting the chat
  // this connection speaks for, which the runtime injects as a request header.
  // As a tool argument the model could name another chat and drive its browser.
  server.registerTool('browser_open_tab', {
    title: 'Open Browser Tab',
    description: 'Opens an integrated desktop browser tab in this chat.',
    inputSchema: {
      url: z.string().url().describe('URL to open.'),
    },
  }, async (input) => callDesktopTool('browser_open_tab', input, context));

  server.registerTool('browser_select_tab', {
    title: 'Select Browser Tab',
    description: 'Focuses an integrated desktop browser tab.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
    },
  }, async (input) => callDesktopTool('browser_select_tab', input, context));

  server.registerTool('browser_close_tab', {
    title: 'Close Browser Tab',
    description: 'Closes an integrated desktop browser tab.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
    },
  }, async (input) => callDesktopTool('browser_close_tab', input, context));

  server.registerTool('browser_navigate', {
    title: 'Navigate Browser Tab',
    description: 'Navigates an integrated desktop browser tab.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      url: z.string().url().describe('URL to navigate to.'),
    },
  }, async (input) => callDesktopTool('browser_navigate', input, context));

  server.registerTool('browser_screenshot', {
    title: 'Browser Screenshot',
    description: 'Captures a screenshot from an integrated desktop browser tab.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
    },
  }, async (input) => callDesktopTool('browser_screenshot', input, context));

  // Not for the model: the runtime's `view_artifact` tool reads the artifact
  // file and calls this, and hides it from the model's tool list.
  server.registerTool('artifact_render', {
    title: 'Render Artifact',
    description: 'Renders an artifact offscreen and reports what it draws, with an optional screenshot.',
    inputSchema: {
      kind: z.enum(['html', 'react', 'slides', 'poster', 'inline']).describe('Artifact kind; `inline` is a page meant for show_html.'),
      title: z.string().describe('Artifact title.'),
      content: z.string().describe('The artifact file content.'),
      slide: z.number().int().min(1).optional().describe('Slides: one slide at full size instead of the overview sheet.'),
      width: z.number().int().min(320).max(2560).optional().describe('Pages: window width in pixels.'),
      image: z.boolean().default(true).describe('Capture a screenshot.'),
      outline: z.boolean().default(false).describe('List the text elements and where they sit.'),
      assets: z.record(z.string(), z.string()).optional().describe('Its images and fonts as data: URLs, by assets/… path.'),
      appearance: z.enum(['light', 'dark']).optional().describe('Inline pages: the colour mode to draw them in.'),
    },
  }, async (input) => callDesktopTool('artifact_render', input, context));

  server.registerTool('browser_navigate_back', {
    title: 'Browser Back',
    description: 'Goes back one entry in an integrated desktop browser tab history.',
    inputSchema: { browserId: z.string().describe('Browser tab id.') },
  }, async (input) => callDesktopTool('browser_navigate_back', input, context));

  server.registerTool('browser_navigate_forward', {
    title: 'Browser Forward',
    description: 'Goes forward one entry in an integrated desktop browser tab history.',
    inputSchema: { browserId: z.string().describe('Browser tab id.') },
  }, async (input) => callDesktopTool('browser_navigate_forward', input, context));

  server.registerTool('browser_handle_dialog', {
    title: 'Browser Handle Dialog',
    description:
      'Sets how a tab answers JavaScript dialogs (alert, confirm, prompt), and reports the last '
      + 'one the page raised. Dialogs never block this browser, so call this BEFORE the action '
      + 'that will raise one — e.g. set accept:true, then click the button whose confirm() you '
      + 'want accepted. Dialogs default to being dismissed (confirm returns false, prompt '
      + 'returns null). Check `lastDialog` afterwards to see what was asked.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      accept: z.boolean().describe('True to accept (OK) dialogs from now on, false to dismiss (Cancel).'),
      promptText: z.string().optional().describe('Text to answer a prompt dialog with.'),
    },
  }, async (input) => callDesktopTool('browser_handle_dialog', input, context));

  server.registerTool('browser_select_option', {
    title: 'Browser Select Option',
    description:
      'Chooses options in a <select> element. Use this rather than browser_click for dropdowns '
      + '— a synthetic click cannot drive a native select popup. Pass several values only for a '
      + 'multiple select.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      ref: z.string().describe('The <select> element, from a snapshot or browser_find/browser_query.'),
      values: z.array(z.string()).min(1).describe('Option values to select.'),
    },
  }, async (input) => callDesktopTool('browser_select_option', input, context));

  server.registerTool('browser_fill_form', {
    title: 'Browser Fill Form',
    description:
      'Sets several form fields in one call — cheaper and less error-prone than a click/type '
      + 'pair per field. Handles text inputs, textareas, selects, checkboxes and radios (pass '
      + '"true"/"false" for those), and contenteditable elements. Reports which refs could not '
      + 'be filled rather than failing the whole call.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      fields: z.array(z.object({
        ref: z.string().describe('The field, from a snapshot or browser_find/browser_query.'),
        value: z.string().describe('Value to set.'),
      })).min(1).describe('Fields to fill.'),
    },
  }, async (input) => callDesktopTool('browser_fill_form', input, context));

  server.registerTool('browser_resize', {
    title: 'Browser Resize',
    description:
      "Resizes the page's viewport, for checking a responsive layout. This overrides the page's "
      + 'own metrics rather than resizing the panel the user is looking at, so it does not move '
      + 'their UI.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      width: z.number().int().min(1).max(10000).describe('Viewport width in CSS pixels.'),
      height: z.number().int().min(1).max(10000).describe('Viewport height in CSS pixels.'),
    },
  }, async (input) => callDesktopTool('browser_resize', input, context));

  server.registerTool('browser_console_messages', {
    title: 'Browser Console Messages',
    description:
      'Reads what the page logged to its console, plus uncaught exceptions. Capture is always on '
      + 'and starts when the tab opens, so an error that already happened is still there — you do '
      + 'not need to reload to catch it. The buffer is cleared on navigation, so it describes the '
      + 'page currently loaded, and holds the most recent 200 entries. Use this first when a page '
      + 'looks broken but renders: a stack trace names the failing code, while a screenshot only '
      + 'shows the symptom. Levels are `log`, `info`, `warn`, `error`, `debug`, and `exception` '
      + '(a throw that broke execution, as opposed to an error someone logged).',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      level: z.string().optional().describe(
        'Return only this level, e.g. "error" or "exception". Omit for everything.',
      ),
      limit: z.number().int().min(1).max(200).optional().describe(
        'Maximum entries, most recent last. Defaults to 50.',
      ),
    },
  }, async (input) => callDesktopTool('browser_console_messages', input, context));

  server.registerTool('browser_network_requests', {
    title: 'Browser Network Requests',
    description:
      'Lists the requests the page made: method, URL, status, MIME type, resource type, and '
      + 'duration, with the error text for anything that failed. Ordered by when the request '
      + 'started. Capture is always on and resets on navigation, keeping the most recent 200. Pass '
      + '`problemsOnly` to see just failures and 4xx/5xx responses — that is usually the whole '
      + 'question when an API call is not working or an asset did not load. Bodies and headers are '
      + 'not captured.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      problemsOnly: z.boolean().optional().describe(
        'Only failed requests and responses with status >= 400.',
      ),
      limit: z.number().int().min(1).max(200).optional().describe(
        'Maximum requests, most recent last. Defaults to 50.',
      ),
    },
  }, async (input) => callDesktopTool('browser_network_requests', input, context));

  server.registerTool('browser_inspect_element', {
    title: 'Browser Inspect Element',
    description:
      'Reads the computed styles and box model of one element — what you would open the devtools '
      + 'inspector for. Takes a `ref` from browser_snapshot, browser_find, or browser_query. '
      + 'Returns its viewport box, a curated set of layout-relevant computed styles (display, '
      + 'position, sizing, flex/grid, spacing, typography, colour, transform), whether it renders '
      + 'at all, and whether its content overflows its box. Use it when a screenshot shows a '
      + 'layout is wrong and you need to know why: `visible: false` explains a missing element, '
      + '`overflowing: true` explains clipped text, and a zero-height box explains a collapsed '
      + 'container.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      ref: z.string().describe('Element ref from a snapshot, browser_find, or browser_query.'),
    },
  }, async (input) => callDesktopTool('browser_inspect_element', input, context));

  server.registerTool('browser_snapshot', {
    title: 'Browser Snapshot',
    description:
      'Reads a summarized accessibility snapshot of an integrated desktop browser tab. Each '
      + 'element carries a `ref` you can pass to browser_click, browser_type, or browser_scroll. '
      + 'Pass `filterRole` when you only care about one kind of element — filtering happens '
      + 'before `maxNodes` is applied, so on a large page it is the difference between seeing '
      + 'every button and running out of budget on text.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      maxNodes: z.number().int().min(1).max(1000).optional().describe('Maximum accessibility nodes to return.'),
      filterRole: z.string().optional().describe(
        'Keep only nodes with this accessibility role, e.g. "button", "link", "textbox". '
        + 'Case-insensitive.',
      ),
    },
  }, async (input) => callDesktopTool('browser_snapshot', input, context));

  server.registerTool('browser_find', {
    title: 'Browser Find Elements',
    description:
      'Finds elements in an integrated desktop browser tab by their visible text. Returns the '
      + 'innermost element for each match — the text of a button also belongs to every ancestor, '
      + 'so the innermost one is the thing you actually want to click. Each match carries a '
      + '`ref` for browser_click, browser_type, or browser_scroll. Only elements that are '
      + 'actually rendered are returned.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      text: z.string().min(1).describe('Visible text to look for.'),
      exact: z.boolean().optional().describe(
        'Require the whole trimmed text to equal `text` rather than merely contain it.',
      ),
      limit: z.number().int().min(1).max(50).optional().describe('Maximum matches to return (default 20).'),
    },
  }, async (input) => callDesktopTool('browser_find', input, context));

  server.registerTool('browser_query', {
    title: 'Browser Query Elements',
    description:
      'Finds elements in an integrated desktop browser tab by CSS selector. Returns each '
      + "element's tag, role, visible text, a fixed set of common attributes (id, name, type, "
      + 'href, value, placeholder, aria-label, data-testid and similar), and a `ref` for '
      + 'browser_click, browser_type, or browser_scroll. Use this when you know the structure '
      + 'you are looking for; use browser_find when you only know the text.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      selector: z.string().min(1).describe('CSS selector, as passed to querySelectorAll.'),
      limit: z.number().int().min(1).max(50).optional().describe('Maximum matches to return (default 20).'),
    },
  }, async (input) => callDesktopTool('browser_query', input, context));

  server.registerTool('browser_click', {
    title: 'Browser Click',
    description:
      'Clicks an element in an integrated desktop browser tab. Prefer `ref` (from a '
      + 'browser_snapshot) for a reliable click on the element; use `x`/`y` viewport pixels only '
      + 'for clicks derived from a screenshot.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      ref: z.string().optional().describe('Element ref from a browser_snapshot.'),
      x: z.number().optional().describe('X coordinate inside the browser viewport.'),
      y: z.number().optional().describe('Y coordinate inside the browser viewport.'),
    },
  }, async (input) => callDesktopTool('browser_click', input, context));

  server.registerTool('browser_type', {
    title: 'Browser Type',
    description: 'Types text into an integrated desktop browser tab, optionally focusing an element first.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      text: z.string().describe('Text to type.'),
      ref: z.string().optional().describe('Element ref from a browser_snapshot to focus before typing.'),
    },
  }, async (input) => callDesktopTool('browser_type', input, context));

  server.registerTool('browser_scroll', {
    title: 'Browser Scroll',
    description:
      'Scrolls an integrated desktop browser tab. Pass a `ref` (from a browser_snapshot) to scroll '
      + 'that element into view, or a `deltaY`/`deltaX` to scroll the view by that many pixels.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      ref: z.string().optional().describe('Element ref to scroll into view.'),
      deltaX: z.number().optional().describe('Horizontal wheel delta in pixels (positive scrolls right).'),
      deltaY: z.number().optional().describe('Vertical wheel delta in pixels (positive scrolls down).'),
    },
  }, async (input) => callDesktopTool('browser_scroll', input, context));

  server.registerTool('browser_press_key', {
    title: 'Browser Press Key',
    description: 'Presses a key in an integrated desktop browser tab.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      key: z.string().describe('Key name, such as Enter, Tab, Escape, ArrowDown, or a single character.'),
    },
  }, async (input) => callDesktopTool('browser_press_key', input, context));

  server.registerTool('browser_wait_for', {
    title: 'Browser Wait For Text',
    description: 'Waits until text appears in an integrated desktop browser tab.',
    inputSchema: {
      browserId: z.string().describe('Browser tab id.'),
      text: z.string().describe('Text to wait for.'),
      timeoutMs: z.number().int().min(0).max(60_000).optional().describe('Maximum wait time in milliseconds.'),
    },
  }, async (input) => callDesktopTool('browser_wait_for', input, context));

  return server;
}

async function callDesktopTool(
  toolName: DesktopMcpToolName,
  input: unknown,
  context: DesktopMcpContext,
): Promise<ReturnType<typeof desktopToolResult>> {
  return desktopToolResult(toolName, await callDesktop(toolName, input, context));
}

async function callDesktop(
  toolName: DesktopMcpToolName,
  input: unknown,
  context: DesktopMcpContext,
): Promise<unknown> {
  if (!process.send) {
    throw new Error('Desktop MCP process IPC is unavailable.');
  }
  const requestId = randomUUID();
  const response = await new Promise<DesktopMcpToolResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingTools.delete(requestId);
      reject(new Error(`Desktop MCP tool timed out: ${toolName}`));
    }, 45_000);
    pendingTools.set(requestId, { resolve, reject, timer });
    process.send?.({
      type: 'tool-request',
      requestId,
      toolName,
      input,
      context,
    });
  });
  if (!response.ok) {
    throw new Error(response.error);
  }
  return response.result;
}

async function cancelDesktop(context: DesktopMcpContext): Promise<DesktopMcpCancelResponse & { ok: true }> {
  if (!process.send) {
    throw new Error('Desktop MCP process IPC is unavailable.');
  }
  const requestId = randomUUID();
  const response = await new Promise<DesktopMcpCancelResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCancels.delete(requestId);
      reject(new Error('Desktop MCP cancel timed out.'));
    }, 10_000);
    pendingCancels.set(requestId, { resolve, reject, timer });
    process.send?.({
      type: 'cancel-request',
      requestId,
      context,
    });
  });
  if (!response.ok) {
    throw new Error(response.error);
  }
  return response;
}

function requestContext(req: { header(name: string): string | undefined }): DesktopMcpContext {
  return {
    workspaceId: normalizedHeader(req.header('x-cairnly-workspace-id')),
    chatId: normalizedHeader(req.header('x-cairnly-chat-id')),
  };
}

function normalizedHeader(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function isToolResponse(message: unknown): message is DesktopMcpToolResponse {
  return isRecord(message)
    && message.type === 'tool-response'
    && typeof message.requestId === 'string'
    && typeof message.ok === 'boolean';
}

function isCancelResponse(message: unknown): message is DesktopMcpCancelResponse {
  return isRecord(message)
    && message.type === 'cancel-response'
    && typeof message.requestId === 'string'
    && typeof message.ok === 'boolean';
}

function isLoopbackAddress(ip: string): boolean {
  return ip === '127.0.0.1'
    || ip === '::1'
    || ip === '::ffff:127.0.0.1'
    || ip.startsWith('127.');
}

function shutdown(): void {
  httpServer.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 1000).unref();
}
