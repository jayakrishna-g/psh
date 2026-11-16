import type { ChatBrowserService } from '../browser/index.js';
import type { ArtifactRenderService } from '../artifact-render/ArtifactRenderService.js';
import { parseArtifactRenderRequest } from '../artifact-render/render-artifact.js';
import type { ChatBrowserSurface } from '../../../shared/browser-surface-types.js';
import type {
  DesktopMcpContext,
  DesktopMcpToolName,
} from '../../../shared/desktop-mcp-types.js';
import { isRecord } from '../../../shared/object-guards.js';
import { sleep } from '../../../shared/async.js';

export type DesktopMcpToolRouterDeps = {
  browsers: ChatBrowserService;
  artifacts: Pick<ArtifactRenderService, 'render'>;
};

type ActiveDesktopMcpOperation = {
  controller: AbortController;
  context: DesktopMcpContext;
};

export class DesktopMcpToolRouter {
  private readonly activeOperations = new Set<ActiveDesktopMcpOperation>();

  constructor(private readonly deps: DesktopMcpToolRouterDeps) {}

  async call(
    toolName: DesktopMcpToolName,
    input: unknown,
    context: DesktopMcpContext,
  ): Promise<unknown> {
    switch (toolName) {
      case 'desktop_ping':
        return {
          ok: true,
          message: 'pong',
        };
      case 'desktop_echo':
        return {
          message: readOptionalString(input, 'message') ?? '',
        };
      case 'desktop_sleep':
        return await this.runAbortable(context, (signal) => this.sleep(input, signal));
      case 'browser_list_tabs':
        return this.listBrowserTabs(input, context);
      case 'browser_open_tab':
        return await this.openBrowserTab(input, context);
      case 'browser_select_tab':
        return await this.selectBrowserTab(input);
      case 'browser_close_tab':
        return await this.closeBrowserTab(input);
      case 'browser_navigate':
        return await this.onTab(input, () => this.navigateBrowser(input));
      case 'browser_screenshot':
        return await this.onTab(input, () => this.screenshotBrowser(input));
      case 'browser_snapshot':
        return await this.onTab(input, () => this.snapshotBrowser(input));
      case 'browser_navigate_back':
        return await this.onTab(input, () => this.historyBrowser(input, 'back'));
      case 'browser_navigate_forward':
        return await this.onTab(input, () => this.historyBrowser(input, 'forward'));
      case 'browser_handle_dialog':
        return await this.onTab(input, () => this.handleBrowserDialog(input));
      case 'browser_select_option':
        return await this.onTab(input, () => this.selectBrowserOption(input));
      case 'browser_fill_form':
        return await this.onTab(input, () => this.fillBrowserForm(input));
      case 'browser_resize':
        return await this.onTab(input, () => this.resizeBrowser(input));
      case 'browser_console_messages':
        return await this.onTab(input, () => this.browserConsoleMessages(input));
      case 'browser_network_requests':
        return await this.onTab(input, () => this.browserNetworkRequests(input));
      case 'browser_inspect_element':
        return await this.onTab(input, () => this.inspectBrowserElement(input));
      case 'browser_find':
        return await this.onTab(input, () => this.findBrowserElements(input));
      case 'browser_query':
        return await this.onTab(input, () => this.queryBrowserElements(input));
      case 'browser_click':
        return await this.onTab(input, () => this.clickBrowser(input));
      case 'browser_type':
        return await this.onTab(input, () => this.typeBrowser(input));
      case 'browser_scroll':
        return await this.onTab(input, () => this.scrollBrowser(input));
      case 'browser_press_key':
        return await this.onTab(input, () => this.pressBrowserKey(input));
      case 'browser_wait_for':
        return await this.onTab(input, () =>
          this.runAbortable(context, (signal) => this.waitForBrowserText(input, signal)));
      case 'artifact_render': {
        const request = parseArtifactRenderRequest(input);
        return await this.runAbortable(context, (signal) => this.deps.artifacts.render(request, signal));
      }
      default:
        assertNever(toolName);
    }
  }

  cancel(context: DesktopMcpContext): number {
    let abortedCount = 0;
    for (const operation of this.activeOperations) {
      if (!matchesContext(operation.context, context)) continue;
      operation.controller.abort();
      abortedCount += 1;
    }
    return abortedCount;
  }

  /**
   * Run a tool that drives one existing tab, flagging that tab as agent-driven
   * while it runs. Wrapping here rather than inside each handler keeps the
   * "who is driving" bookkeeping in one place, and out of the tool logic.
   *
   * Tools that don't target an existing tab (list/open) are not wrapped: there
   * is nothing to flag yet. If the id is missing or malformed we still run the
   * tool, so the handler reports the real argument error rather than this.
   */
  private async onTab<T>(input: unknown, run: () => Promise<T>): Promise<T> {
    const browserId = readOptionalString(input, 'browserId');
    if (!browserId) return await run();
    return await this.deps.browsers.runAgentAction(browserId, run);
  }

  private async runAbortable<T>(
    context: DesktopMcpContext,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const active: ActiveDesktopMcpOperation = {
      controller: new AbortController(),
      context,
    };
    this.activeOperations.add(active);
    try {
      return await operation(active.controller.signal);
    } finally {
      this.activeOperations.delete(active);
    }
  }

  private async sleep(input: unknown, signal: AbortSignal): Promise<unknown> {
    const ms = clampNumber(readOptionalNumber(input, 'ms') ?? 1000, 0, 30_000);
    await sleep(ms, signal);
    return { sleptMs: ms };
  }

  private listBrowserTabs(input: unknown, context: DesktopMcpContext): unknown {
    void input;
    const chatId = context.chatId;
    if (!chatId) {
      throw new Error('chatId context is required to list browser tabs.');
    }
    const tabs = this.deps.browsers.listByChat(chatId);
    return {
      tabs: tabs.map(serializeBrowserSurface),
    };
  }

  private async openBrowserTab(input: unknown, context: DesktopMcpContext): Promise<unknown> {
    const url = readRequiredString(input, 'url');
    // Both come from the connection's routing headers, never from the model —
    // a model-supplied pane/chat could target another chat's browser. The pane
    // is resolved from the chat by the renderer.
    const workspaceId = context.workspaceId;
    const chatId = context.chatId;
    if (!workspaceId) {
      throw new Error('workspaceId is required to open a browser tab.');
    }
    if (!chatId) {
      throw new Error('chatId is required to open a browser tab.');
    }
    // The agent's tab comes forward, opening the side panel, so the reader
    // sees the page it is working in.
    const tab = await this.deps.browsers.openVisible({
      workspaceId,
      chatId,
      url,
    });
    return {
      tab: serializeBrowserSurface(tab),
    };
  }

  private async selectBrowserTab(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    return {
      browserId,
      selected: await this.deps.browsers.selectVisible(browserId),
    };
  }

  private async closeBrowserTab(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    return {
      browserId,
      closed: await this.deps.browsers.closeVisible(browserId),
    };
  }

  private async navigateBrowser(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const url = readRequiredString(input, 'url');
    const tab = await this.deps.browsers.navigate({ browserId, url });
    if (!tab) {
      throw new Error(`Browser tab not found: ${browserId}`);
    }
    return {
      tab: serializeBrowserSurface(tab),
    };
  }

  private async screenshotBrowser(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const screenshot = await this.deps.browsers.captureScreenshot(browserId);
    if (!screenshot) {
      throw new Error(`Browser tab not found or screenshot unavailable: ${browserId}`);
    }
    return {
      browserId,
      screenshot,
    };
  }

  private async historyBrowser(input: unknown, direction: 'back' | 'forward'): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const tab = direction === 'back'
      ? this.deps.browsers.goBack(browserId)
      : this.deps.browsers.goForward(browserId);
    if (!tab) {
      throw new Error(`Browser tab not found: ${browserId}`);
    }
    return { tab: serializeBrowserSurface(tab) };
  }

  private async handleBrowserDialog(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const accept = readOptionalBoolean(input, 'accept') ?? false;
    const result = await this.deps.browsers.handleDialog({
      browserId,
      accept,
      promptText: readOptionalString(input, 'promptText'),
    });
    if (!result) {
      throw new Error(`Browser tab not found: ${browserId}`);
    }
    return result;
  }

  private async selectBrowserOption(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const ref = readRequiredString(input, 'ref');
    const values = readStringArray(input, 'values');
    if (values.length === 0) {
      throw new Error('browser_select_option requires at least one value.');
    }
    return {
      browserId,
      ref,
      selected: await this.deps.browsers.selectOption({ browserId, ref, values }),
    };
  }

  private async fillBrowserForm(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const fields = readFormFields(input);
    if (fields.length === 0) {
      throw new Error('browser_fill_form requires at least one field with a ref and a value.');
    }
    const result = await this.deps.browsers.fillForm({ browserId, fields });
    if (!result) {
      throw new Error(`Browser tab not found: ${browserId}`);
    }
    return result;
  }

  private async resizeBrowser(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const width = readOptionalNumber(input, 'width');
    const height = readOptionalNumber(input, 'height');
    if (typeof width !== 'number' || typeof height !== 'number') {
      throw new Error('browser_resize requires both width and height.');
    }
    return {
      browserId,
      resized: await this.deps.browsers.resizeViewport({ browserId, width, height }),
    };
  }

  private async browserConsoleMessages(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const result = this.deps.browsers.consoleMessages({
      browserId,
      level: readOptionalString(input, 'level'),
      limit: readOptionalNumber(input, 'limit'),
    });
    if (!result) {
      throw new Error(`Browser tab not found: ${browserId}`);
    }
    return result;
  }

  private async browserNetworkRequests(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const result = this.deps.browsers.networkRequests({
      browserId,
      problemsOnly: readOptionalBoolean(input, 'problemsOnly'),
      limit: readOptionalNumber(input, 'limit'),
    });
    if (!result) {
      throw new Error(`Browser tab not found: ${browserId}`);
    }
    return result;
  }

  private async inspectBrowserElement(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const ref = readRequiredString(input, 'ref');
    const result = await this.deps.browsers.inspectElement({ browserId, ref });
    if (!result) {
      throw new Error(
        `Could not inspect ${ref}. The ref may be stale — take a fresh snapshot.`,
      );
    }
    return result;
  }

  private async findBrowserElements(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const text = readRequiredString(input, 'text');
    const found = await this.deps.browsers.findElements({
      browserId,
      text,
      exact: readOptionalBoolean(input, 'exact'),
      limit: readOptionalNumber(input, 'limit'),
    });
    if (!found) {
      throw new Error(`Browser tab not found: ${browserId}`);
    }
    return found;
  }

  private async queryBrowserElements(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const selector = readRequiredString(input, 'selector');
    const found = await this.deps.browsers.queryElements({
      browserId,
      selector,
      limit: readOptionalNumber(input, 'limit'),
    });
    if (!found) {
      throw new Error(`Browser tab not found: ${browserId}`);
    }
    return found;
  }

  private async snapshotBrowser(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const maxNodes = readOptionalNumber(input, 'maxNodes');
    const snapshot = await this.deps.browsers.snapshotAccessibility(
      browserId,
      maxNodes,
      readOptionalString(input, 'filterRole'),
    );
    if (!snapshot) {
      throw new Error(`Browser tab not found: ${browserId}`);
    }
    return {
      snapshot,
    };
  }

  private async clickBrowser(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const ref = readOptionalString(input, 'ref');
    const x = readOptionalNumber(input, 'x');
    const y = readOptionalNumber(input, 'y');
    if (ref === undefined && (x === undefined || y === undefined)) {
      throw new Error('browser_click requires a ref, or both x and y.');
    }
    return {
      browserId,
      clicked: await this.deps.browsers.click({ browserId, ref, x, y }),
    };
  }

  private async typeBrowser(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const text = readRequiredString(input, 'text');
    const ref = readOptionalString(input, 'ref');
    return {
      browserId,
      typed: await this.deps.browsers.typeText({ browserId, text, ref }),
    };
  }

  private async scrollBrowser(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const ref = readOptionalString(input, 'ref');
    const deltaX = readOptionalNumber(input, 'deltaX');
    const deltaY = readOptionalNumber(input, 'deltaY');
    if (ref === undefined && deltaX === undefined && deltaY === undefined) {
      throw new Error('browser_scroll requires a ref, or a deltaX/deltaY.');
    }
    return {
      browserId,
      scrolled: await this.deps.browsers.scroll({ browserId, ref, deltaX, deltaY }),
    };
  }

  private async pressBrowserKey(input: unknown): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const key = readRequiredString(input, 'key');
    return {
      browserId,
      pressed: await this.deps.browsers.pressKey({ browserId, key }),
    };
  }

  private async waitForBrowserText(input: unknown, signal: AbortSignal): Promise<unknown> {
    const browserId = readRequiredString(input, 'browserId');
    const text = readRequiredString(input, 'text');
    const timeoutMs = readOptionalNumber(input, 'timeoutMs');
    const result = await this.deps.browsers.waitForText({ browserId, text, timeoutMs, signal });
    if (!result) {
      throw new Error(`Browser tab not found: ${browserId}`);
    }
    return result;
  }
}

function serializeBrowserSurface(surface: ChatBrowserSurface): Record<string, unknown> {
  return {
    browserId: surface.browserId,
    surfaceId: surface.surfaceId,
    paneId: surface.paneId,
    workspaceId: surface.workspaceId,
    chatId: surface.chatId,
    url: surface.url,
    title: surface.title ?? null,
    favicon: surface.favicon ?? null,
    loadingState: surface.loadingState,
    canGoBack: surface.canGoBack,
    canGoForward: surface.canGoForward,
    error: surface.error ?? null,
  };
}

function readRequiredString(input: unknown, key: string): string {
  const value = readOptionalString(input, key);
  if (!value) {
    throw new Error(`${key} is required.`);
  }
  return value;
}

function readStringArray(input: unknown, key: string): string[] {
  if (!isRecord(input)) return [];
  const value = input[key];
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function readFormFields(input: unknown): Array<{ ref: string; value: string }> {
  if (!isRecord(input)) return [];
  const value = input.fields;
  if (!Array.isArray(value)) return [];
  const fields: Array<{ ref: string; value: string }> = [];
  for (const raw of value) {
    if (!isRecord(raw)) continue;
    if (typeof raw.ref !== 'string' || !raw.ref.trim()) continue;
    if (typeof raw.value !== 'string') continue;
    fields.push({ ref: raw.ref, value: raw.value });
  }
  return fields;
}

function readOptionalBoolean(input: unknown, key: string): boolean | undefined {
  if (!isRecord(input)) return undefined;
  const value = input[key];
  return typeof value === 'boolean' ? value : undefined;
}

function readOptionalString(input: unknown, key: string): string | undefined {
  if (!isRecord(input)) return undefined;
  const value = input[key];
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

function readOptionalNumber(input: unknown, key: string): number | undefined {
  if (!isRecord(input)) return undefined;
  const value = input[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function matchesContext(operation: DesktopMcpContext, target: DesktopMcpContext): boolean {
  if (target.chatId) return operation.chatId === target.chatId;
  if (target.workspaceId) return operation.workspaceId === target.workspaceId;
  return true;
}

function assertNever(value: never): never {
  throw new Error(`Unsupported desktop MCP tool: ${String(value)}`);
}
