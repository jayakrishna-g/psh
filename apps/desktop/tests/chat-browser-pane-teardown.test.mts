import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatBrowserService } from '../src/main/services/browser/index.ts';
import type { ChatBrowserSurface } from '../src/shared/browser-surface-types.ts';

/**
 * Closing a pane must tear its browsers down for the user, the agent and the
 * native view alike.
 *
 * This is not covered by the dock's per-panel removal event: disposing a
 * mini-dock calls `panel.dispose()` on each panel instead of removing it, and
 * dockview disposes its emitters first regardless, so `onDidRemovePanel` never
 * fires for a closing pane. Terminals dodge this by tearing down from a React
 * unmount cleanup; browsers deliberately do not (a chat switch unmounts the
 * side panel while the tabs must stay alive for that chat's agent), so the
 * pane-scoped sweep below is what keeps the agent's view and the user's in sync.
 */

/**
 * `surfaceId` is the dock panel's own id; `browserId` namespaces it by pane
 * (see `nativeBrowserId`). Keeping that distinction here matters — reconciling
 * compares dock panel ids against `surfaceId`, not `browserId`.
 */
function surface(
  surfaceId: string,
  paneId: string,
  chatId: string,
): ChatBrowserSurface {
  return {
    browserId: `${paneId}::${surfaceId}`,
    surfaceId,
    paneId,
    workspaceId: 'ws1',
    chatId,
    url: 'https://example.com',
    loadingState: 'idle',
    canGoBack: false,
    canGoForward: false,
    error: null,
  };
}

function serviceWithFakeViews() {
  const destroyedPanes: string[] = [];
  let record!: (s: ChatBrowserSurface) => void;

  const reconciled: Array<{ paneId: string; live: string[] }> = [];

  const views = {
    destroyByPane(paneId: string) {
      destroyedPanes.push(paneId);
      return 1;
    },
    reconcilePane(paneId: string, liveSurfaceIds: ReadonlySet<string>) {
      reconciled.push({ paneId, live: Array.from(liveSurfaceIds) });
      return 0;
    },
    reconcilePanes() {
      return 0;
    },
    // False models the case that matters: no native view answered, because it
    // never registered or was already reaped.
    detach: () => false,
    listByChat: () => [],
    listAll: () => [],
  };

  const service = new ChatBrowserService(undefined, {
    createNativeViews: (recordFn) => {
      record = recordFn;
      return views as never;
    },
  });

  return {
    service,
    destroyedPanes,
    reconciled,
    record: (s: ChatBrowserSurface) => record(s),
  };
}

test('closing a pane destroys that pane native browser views', () => {
  const { service, destroyedPanes } = serviceWithFakeViews();

  service.destroyPane('pane-1');

  assert.deepEqual(destroyedPanes, ['pane-1']);
});

test('closing a pane drops its tabs from the agent-visible list', () => {
  const { service, record } = serviceWithFakeViews();
  record(surface('tool-browser-a', 'pane-1', 'chat-1'));
  record(surface('tool-browser-b', 'pane-2', 'chat-2'));

  service.destroyPane('pane-1');

  // The closed pane's tab is gone for the agent...
  assert.deepEqual(service.listByChat('chat-1'), []);
  // ...while an unrelated pane keeps its own, so closing one chat never
  // silently disarms another chat's background agent.
  assert.deepEqual(
    service.listByChat('chat-2').map((s) => s.browserId),
    ['pane-2::tool-browser-b'],
  );
});

/**
 * A native view is not in the DOM, so closing its panel does not destroy it —
 * some code path has to say so. When one is missed, the view keeps painting
 * over the app with no panel behind it. Reconciling against the panels the dock
 * actually reports is the backstop that makes any such miss self-healing.
 */
test('reconciling a pane drops tabs whose panel is gone from the dock', () => {
  const { service, record } = serviceWithFakeViews();
  record(surface('tool-browser-a', 'pane-1', 'chat-1'));
  record(surface('tool-browser-b', 'pane-1', 'chat-1'));

  // The dock reports only tab B still open — A's panel was closed.
  service.reconcilePane('pane-1', new Set(['tool-browser-b']), Date.now(), {
    workspaceId: 'ws1',
    chatId: 'chat-1',
  });

  assert.deepEqual(
    service.listByChat('chat-1').map((s) => s.browserId),
    ['pane-1::tool-browser-b'],
  );
});

test('reconciling a pane leaves other panes untouched', () => {
  const { service, record } = serviceWithFakeViews();
  record(surface('tool-browser-a', 'pane-1', 'chat-1'));
  record(surface('tool-browser-b', 'pane-2', 'chat-2'));

  // A snapshot for pane-1 says it has no browser panels at all. Pane 2 is not
  // described by that snapshot, so its tab must survive — otherwise a chat
  // switch would silently disarm another chat's agent.
  service.reconcilePane('pane-1', new Set<string>(), Date.now(), {
    workspaceId: 'ws1',
    chatId: 'chat-1',
  });

  assert.deepEqual(service.listByChat('chat-1'), []);
  assert.deepEqual(
    service.listByChat('chat-2').map((s) => s.browserId),
    ['pane-2::tool-browser-b'],
  );
});

test('a pane that no longer exists loses its tabs', () => {
  const { service, record } = serviceWithFakeViews();
  record(surface('tool-browser-a', 'pane-1', 'chat-1'));
  record(surface('tool-browser-b', 'pane-2', 'chat-2'));

  // The outer dock reports only pane-2 open: pane-1 is gone for good, so its
  // tabs cannot come back and must not linger in the agent's view.
  service.reconcilePanes(new Set(['pane-2']), Date.now());

  assert.deepEqual(service.listByChat('chat-1'), []);
  assert.deepEqual(
    service.listByChat('chat-2').map((s) => s.browserId),
    ['pane-2::tool-browser-b'],
  );
});

test('closing a tab drops it even when no native view answered', () => {
  const { service, record } = serviceWithFakeViews();
  // An agent-opened tab whose native view never registered (slow or failed
  // mount) still has a service record. Closing its panel must clear it, or the
  // agent keeps listing a tab the user has closed.
  record(surface('tool-browser-a', 'pane-1', 'chat-1'));

  service.detachNativeView({ browserId: 'pane-1::tool-browser-a' });

  assert.deepEqual(service.listByChat('chat-1'), []);
});

test('switching chats in the same pane retains the previous chat browser', () => {
  const { service, record } = serviceWithFakeViews();
  record(surface('tool-browser-a', 'pane-1', 'chat-1'));
  record(surface('tool-browser-b', 'pane-1', 'chat-2'));

  service.reconcilePane('pane-1', new Set(['tool-browser-b']), Date.now(), {
    workspaceId: 'ws1',
    chatId: 'chat-2',
  });

  assert.deepEqual(
    service.listByChat('chat-1').map((s) => s.surfaceId),
    ['tool-browser-a'],
  );
  assert.deepEqual(
    service.listByChat('chat-2').map((s) => s.surfaceId),
    ['tool-browser-b'],
  );
});

test('a chat with no browser tabs does not close another chat browser in its pane', () => {
  const { service, record } = serviceWithFakeViews();
  record(surface('tool-browser-a', 'pane-1', 'chat-1'));

  service.reconcilePane('pane-1', new Set(), Date.now(), {
    workspaceId: 'ws1',
    chatId: 'chat-2',
  });

  assert.deepEqual(
    service.listByChat('chat-1').map((s) => s.surfaceId),
    ['tool-browser-a'],
  );
});

test('reconciliation still closes missing tabs for the observed chat only', () => {
  const { service, record } = serviceWithFakeViews();
  record(surface('tool-browser-a', 'pane-1', 'chat-1'));
  record(surface('tool-browser-b', 'pane-1', 'chat-1'));
  record(surface('tool-browser-c', 'pane-1', 'chat-2'));

  service.reconcilePane('pane-1', new Set(['tool-browser-b']), Date.now(), {
    workspaceId: 'ws1',
    chatId: 'chat-1',
  });

  assert.deepEqual(
    service.listByChat('chat-1').map((s) => s.surfaceId),
    ['tool-browser-b'],
  );
  assert.deepEqual(
    service.listByChat('chat-2').map((s) => s.surfaceId),
    ['tool-browser-c'],
  );
});

test('reconciliation retains an identically named chat in another workspace', () => {
  const { service, record } = serviceWithFakeViews();
  record(surface('tool-browser-a', 'pane-1', 'chat-1'));
  record({
    ...surface('tool-browser-b', 'pane-1', 'chat-1'),
    workspaceId: 'ws2',
  });

  service.reconcilePane('pane-1', new Set(), Date.now(), {
    workspaceId: 'ws2',
    chatId: 'chat-1',
  });

  assert.deepEqual(
    service.listByChat('chat-1').map((s) => s.surfaceId),
    ['tool-browser-a'],
  );
});
