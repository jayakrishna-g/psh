import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatBrowserService } from '../src/main/services/browser/index.ts';
import type { SurfaceDisplayService } from '../src/main/services/surface-display/index.ts';
import type {
  DockControlCommandInput,
  DockControlCommandName,
  DockControlResultOf,
} from '../src/shared/surface-display-types.ts';

function fakeSurfaceDisplay(
  handler: (command: DockControlCommandInput) => DockControlResultOf,
): SurfaceDisplayService {
  return {
    send: async <TName extends DockControlCommandName>(
      command: DockControlCommandInput<TName>,
    ) => handler(command) as DockControlResultOf<TName>,
  } as unknown as SurfaceDisplayService;
}

test('browser service opens visible surfaces through integrated panel commands', async () => {
  const commands: DockControlCommandInput[] = [];
  const service = new ChatBrowserService(fakeSurfaceDisplay((command) => {
    commands.push(command);
    if (command.type === 'openPanel') {
      return {
        commandId: 'browser-open',
        type: 'openPanel',
        ok: true,
        paneId: command.paneId ?? 'pane-1',
        panelId: 'tool-browser-visible',
        kind: command.panel.kind,
      };
    }
    return {
      commandId: 'browser-close',
      type: 'closePanel',
      ok: true,
      paneId: command.paneId ?? 'pane-1',
      panelId: command.type === 'closePanel' ? command.panelId : '',
    };
  }));

  const browser = await service.openVisible({
    paneId: 'pane-1',
    workspaceId: 'workspace-1',
    chatId: 'chat-1',
    url: 'https://example.com',
  });

  assert.equal(browser.surfaceId, 'tool-browser-visible');
  assert.equal(browser.url, 'https://example.com');
  assert.equal(await service.closeVisible(browser.browserId), true);
  assert.deepEqual(commands.map((command) => command.type), [
    'openPanel',
    'closePanel',
  ]);
});

test('browser service waits for native view registration before openVisible resolves', async () => {
  const surfaces = new Map<string, any>();
  const service = new ChatBrowserService(
    fakeSurfaceDisplay((command) => {
      assert.equal(command.type, 'openPanel');
      return {
        commandId: 'browser-open',
        type: 'openPanel',
        ok: true,
        paneId: command.paneId ?? 'pane-1',
        panelId: 'tool-browser-visible',
        kind: command.panel.kind,
      };
    }),
    {
      nativeReadyTimeoutMs: 1_000,
      nativeViews: {
        get: (browserId: string) => surfaces.get(browserId) ?? null,
        register: (request: any) => {
          const surface = {
            browserId: request.browserId,
            surfaceId: request.surfaceId,
            paneId: request.paneId,
            workspaceId: request.workspaceId,
            chatId: request.chatId,
            url: request.url,
            loadingState: 'idle',
            canGoBack: false,
            canGoForward: false,
            error: null,
          };
          surfaces.set(request.browserId, surface);
          return surface;
        },
      } as any,
    },
  );

  let resolved = false;
  const opening = service.openVisible({
    paneId: 'pane-1',
    workspaceId: 'workspace-1',
    chatId: 'chat-1',
    url: 'https://example.com',
  }).then((surface) => {
    resolved = true;
    return surface;
  });

  await Promise.resolve();
  assert.equal(resolved, false, 'openVisible should wait for the native browser view');

  // The renderer registers with the chat-scoped browserId (surfaceId is the
  // dockview panel id), matching what openVisible awaits. Scoping by chat rather
  // than pane is what lets a tab keep its identity when the chat is reopened in
  // a different pane.
  service.registerNativeView({
    browserId: 'chat-1::tool-browser-visible',
    surfaceId: 'tool-browser-visible',
    paneId: 'pane-1',
    workspaceId: 'workspace-1',
    chatId: 'chat-1',
    url: 'https://example.com',
    rendererInstanceId: 'renderer-1',
  });

  const browser = await opening;
  assert.equal(resolved, true);
  assert.equal(browser.browserId, 'chat-1::tool-browser-visible');
});

test('browser service preserves browser state when renderer surface detaches', () => {
  const surfaces = new Map<string, any>();
  const detachCalls: Array<{ browserId: string; rendererInstanceId?: string }> = [];
  const service = new ChatBrowserService(undefined, {
    nativeViews: {
      get: (browserId: string) => surfaces.get(browserId) ?? null,
      listByChat: () => [],
      listAll: () => Array.from(surfaces.values()),
      register: (request: any) => {
        const surface = {
          browserId: request.browserId,
          surfaceId: request.surfaceId,
          paneId: request.paneId,
          workspaceId: request.workspaceId,
          chatId: request.chatId,
          url: request.url,
          loadingState: 'idle',
          canGoBack: false,
          canGoForward: false,
          error: null,
        };
        surfaces.set(request.browserId, surface);
        return surface;
      },
      detach: (browserId: string, rendererInstanceId?: string) => {
        detachCalls.push({ browserId, rendererInstanceId });
        if (!rendererInstanceId) surfaces.delete(browserId);
        return true;
      },
    } as any,
  });

  service.registerNativeView({
    browserId: 'tool-browser-visible',
    surfaceId: 'tool-browser-visible',
    paneId: 'pane-1',
    workspaceId: 'workspace-1',
    chatId: 'chat-1',
    url: 'https://example.com',
    rendererInstanceId: 'renderer-1',
  });

  assert.equal(service.detachNativeView({
    browserId: 'tool-browser-visible',
    rendererInstanceId: 'renderer-1',
  }), true);
  assert.equal(service.get('tool-browser-visible')?.url, 'https://example.com');

  assert.equal(service.detachNativeView({ browserId: 'tool-browser-visible' }), true);
  assert.equal(service.get('tool-browser-visible'), null);
  assert.deepEqual(detachCalls, [
    { browserId: 'tool-browser-visible', rendererInstanceId: 'renderer-1' },
    { browserId: 'tool-browser-visible', rendererInstanceId: undefined },
  ]);
});
