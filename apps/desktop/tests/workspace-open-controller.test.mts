import assert from 'node:assert/strict';
import test from 'node:test';

import {
  WorkspaceOpenController,
  type WorkspaceOpenControllerDeps,
} from '../src/main/app/workspace-open-controller.ts';

type Harness = {
  controller: WorkspaceOpenController;
  calls: string[];
  failures: Array<{ requestedPath: string; error: unknown }>;
  getPendingPath(): string | null;
  setPendingPath(value: string | null): void;
  setShuttingDown(value: boolean): void;
};

function createHarness(
  overrides: Partial<WorkspaceOpenControllerDeps> = {},
): Harness {
  const calls: string[] = [];
  const failures: Array<{ requestedPath: string; error: unknown }> = [];
  let pendingPath: string | null = null;
  let shuttingDown = false;
  const deps: WorkspaceOpenControllerDeps = {
    resolveDirectory: async (requestedPath) => `/canonical${requestedPath}`,
    showWindow: () => { calls.push('show'); },
    rememberFolder: (workspacePath) => { calls.push(`remember:${workspacePath}`); },
    getPendingPath: () => pendingPath,
    setPendingPath: (workspacePath) => {
      pendingPath = workspacePath;
      calls.push(`pending:${workspacePath ?? 'null'}`);
    },
    initializeWorkspace: async (workspacePath) => {
      calls.push(`initialize:${workspacePath}`);
      return { workspaceId: `id:${workspacePath}` };
    },
    navigateToWorkspace: (workspaceId, source) => {
      calls.push(`navigate:${workspaceId}:${source}`);
    },
    reportFailure: (requestedPath, error) => {
      failures.push({ requestedPath, error });
    },
    isShuttingDown: () => shuttingDown,
    ...overrides,
  };

  return {
    controller: new WorkspaceOpenController(deps),
    calls,
    failures,
    getPendingPath: () => pendingPath,
    setPendingPath: (value) => { pendingPath = value; },
    setShuttingDown: (value) => { shuttingDown = value; },
  };
}

test('workspace open waits for readiness, persists until success, and then navigates', async () => {
  const harness = createHarness();

  assert.equal(harness.controller.enqueue('/workspace', 'url'), true);
  assert.equal(harness.controller.hasPendingRequests(), true);
  assert.deepEqual(harness.calls, []);

  harness.controller.setReady();
  await harness.controller.waitForIdle();

  assert.deepEqual(harness.calls, [
    'show',
    'remember:/canonical/workspace',
    'pending:/canonical/workspace',
    'initialize:/canonical/workspace',
    'pending:null',
    'navigate:id:/canonical/workspace:url',
  ]);
  assert.equal(harness.getPendingPath(), null);
  assert.equal(harness.controller.hasPendingRequests(), false);
});

test('workspace open keeps the canonical pending path when activation fails', async () => {
  const activationError = new Error('Authentication required');
  const harness = createHarness({
    initializeWorkspace: async () => { throw activationError; },
  });

  harness.controller.enqueue('/workspace', 'initial-launch');
  harness.controller.setReady();
  await harness.controller.waitForIdle();

  assert.equal(harness.getPendingPath(), '/canonical/workspace');
  assert.deepEqual(harness.failures, [{
    requestedPath: '/workspace',
    error: activationError,
  }]);
  assert.equal(harness.calls.some((call) => call.startsWith('navigate:')), false);
});

test('a newer explicit workspace choice prevents stale external navigation', async () => {
  let supersedePendingOpen = () => {};
  const harness = createHarness({
    initializeWorkspace: async (workspacePath) => {
      supersedePendingOpen();
      return { workspaceId: `id:${workspacePath}` };
    },
  });
  supersedePendingOpen = () => harness.setPendingPath(null);

  harness.controller.enqueue('/workspace', 'url');
  harness.controller.setReady();
  await harness.controller.waitForIdle();

  assert.equal(harness.getPendingPath(), null);
  assert.equal(harness.calls.some((call) => call.startsWith('navigate:')), false);
});

test('workspace open deduplicates identical requests and processes different paths serially', async () => {
  let activeInitializations = 0;
  let maxActiveInitializations = 0;
  const harness = createHarness({
    initializeWorkspace: async (workspacePath) => {
      activeInitializations += 1;
      maxActiveInitializations = Math.max(maxActiveInitializations, activeInitializations);
      await Promise.resolve();
      activeInitializations -= 1;
      return { workspaceId: workspacePath };
    },
  });

  assert.equal(harness.controller.enqueue('/one', 'url'), true);
  assert.equal(harness.controller.enqueue('/one', 'file-manager'), false);
  assert.equal(harness.controller.enqueue('/two', 'file-manager'), true);
  harness.controller.setReady();
  await harness.controller.waitForIdle();

  assert.equal(maxActiveInitializations, 1);
  assert.deepEqual(
    harness.calls.filter((call) => call.startsWith('navigate:')),
    [
      'navigate:/canonical/one:url',
      'navigate:/canonical/two:file-manager',
    ],
  );
});

test('workspace open discards queued requests during shutdown without restarting its drain', async () => {
  let initializeCount = 0;
  const harness = createHarness({
    initializeWorkspace: async () => {
      initializeCount += 1;
      return { workspaceId: 'unexpected' };
    },
  });

  harness.controller.enqueue('/workspace', 'url');
  harness.setShuttingDown(true);
  harness.controller.setReady();
  await harness.controller.waitForIdle();

  assert.equal(initializeCount, 0);
  assert.equal(harness.controller.hasPendingRequests(), false);
});
