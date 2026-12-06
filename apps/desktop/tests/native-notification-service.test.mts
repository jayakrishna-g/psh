import assert from 'node:assert/strict';
import test from 'node:test';

import { createNativeNotificationService } from '../src/main/ipc/notification-service.ts';
import { RouteService } from '../src/main/services/route/index.ts';
import type { NativeNotificationRequest } from '../src/shared/notification-events.ts';

const request: NativeNotificationRequest = {
  event: {
    type: 'turn.completed',
    id: 'assistant-1',
    occurredAt: 123,
    workspaceId: 'workspace-1',
    chatId: 'chat-1',
    chatTitle: 'Compile the app',
  },
  title: 'Task completed',
  untitledChatTitle: 'Untitled chat',
};

class FakeNotification {
  shown = false;
  closed = false;
  private clickListener: (() => void) | null = null;
  private closeListener: (() => void) | null = null;
  private showListener: (() => void) | null = null;
  private failedListener: ((error: unknown) => void) | null = null;

  constructor(readonly options: { title: string; body: string }) {}

  onClick(listener: () => void): void {
    this.clickListener = listener;
  }

  onClose(listener: () => void): void {
    this.closeListener = listener;
  }

  onShow(listener: () => void): void {
    this.showListener = listener;
  }

  onFailed(listener: (error: unknown) => void): void {
    this.failedListener = listener;
  }

  show(): void {
    this.shown = true;
    this.showListener?.();
  }

  close(): void {
    this.closed = true;
    this.closeListener?.();
  }

  click(): void {
    this.clickListener?.();
  }

  fail(error: unknown): void {
    this.failedListener?.(error);
  }
}

class FakeWindow {
  destroyed = false;
  focused = false;
  minimized = false;
  restored = false;
  shown = false;

  isDestroyed(): boolean { return this.destroyed; }
  isFocused(): boolean { return this.focused; }
  isMinimized(): boolean { return this.minimized; }
  restore(): void { this.restored = true; }
  show(): void { this.shown = true; }
  focus(): void { this.focused = true; }
}

function createHarness(options: { maxActiveNotifications?: number } = {}) {
  let currentWindow: FakeWindow | null = new FakeWindow();
  const notifications: FakeNotification[] = [];
  const actions: string[] = [];
  let attentionRequests = 0;
  const service = createNativeNotificationService({
    getWindow: () => currentWindow,
    ensureWindow: () => {
      actions.push('ensure-window');
      currentWindow = new FakeWindow();
      return currentWindow;
    },
    routeService: {
      setNextInitialRoute: (route) => actions.push(`initial:${route}`),
      navigateTo: (route) => actions.push(`navigate:${route}`),
    },
    isNotificationSupported: () => true,
    createNotification: (notificationOptions) => {
      const notification = new FakeNotification(notificationOptions);
      notifications.push(notification);
      return notification;
    },
    requestAttention: () => { attentionRequests += 1; },
    logger: { info: () => {}, warn: () => {} },
    maxActiveNotifications: options.maxActiveNotifications,
  });

  return {
    service,
    notifications,
    actions,
    attentionRequests: () => attentionRequests,
    getWindow: () => currentWindow,
    setWindow: (window: FakeWindow | null) => { currentWindow = window; },
  };
}

test('every native notification category routes clicks to the exact chat', () => {
  const requests: NativeNotificationRequest[] = [
    request,
    {
      ...request,
      event: { ...request.event, type: 'approval.required' },
      title: 'Approval needed',
    },
  ];

  for (const candidate of requests) {
    const harness = createHarness();
    harness.service.handle(candidate);
    assert.equal(harness.notifications.length, 1);

    harness.setWindow(null);
    harness.notifications[0]!.click();

    assert.deepEqual(harness.actions, [
      'initial:/workspace/workspace-1/chat/chat-1',
      'ensure-window',
    ]);
    assert.equal(harness.getWindow()?.shown, true);
    assert.equal(harness.getWindow()?.focused, true);
  }
});

test('scheduler notifications are delivered even focused, or with no window at all', () => {
  // Every other category is suppressed while the user is looking at the
  // window, because they are watching the thing that finished. A scheduled
  // run finishes while they are doing something else -- often with the window
  // closed -- so it is the one category exempt from both suppressions. This
  // used to be checked by matching `isSchedulerEvent` in the service source,
  // which would have passed just as happily with the branch deleted.
  const runCompleted: NativeNotificationRequest = {
    ...request,
    event: { ...request.event, type: 'scheduler.run.completed', outcome: 'success' },
    title: 'Scheduled task finished',
  };
  const taskChanged: NativeNotificationRequest = {
    event: {
      type: 'scheduler.task',
      id: 'task-1',
      occurredAt: 123,
      workspaceId: 'workspace-1',
      chatId: null,
      chatTitle: 'Nightly report',
      kind: 'scheduled',
    },
    title: 'Task scheduled',
    untitledChatTitle: 'Untitled chat',
  };

  const focused = createHarness();
  const window = focused.getWindow();
  assert.ok(window);
  window.focused = true;
  focused.service.handle(request);
  assert.equal(focused.notifications.length, 0, 'a turn completion is still suppressed');
  focused.service.handle(runCompleted);
  focused.service.handle(taskChanged);
  assert.equal(focused.notifications.length, 2, 'both scheduler categories survive focus');

  const windowless = createHarness();
  windowless.setWindow(null);
  windowless.service.handle(request);
  assert.equal(windowless.notifications.length, 0, 'no window, nothing to notify about');
  windowless.service.handle(runCompleted);
  assert.equal(windowless.notifications.length, 1, 'a finished run reports with no window');
  assert.equal(windowless.attentionRequests(), 0, 'and asks no window for attention');
});

test('native notification service suppresses chat categories while focused', () => {
  const harness = createHarness();
  const window = harness.getWindow();
  assert.ok(window);
  window.focused = true;

  harness.service.handle(request);
  harness.service.handle({
    ...request,
    event: { ...request.event, type: 'approval.required' },
  });

  assert.equal(harness.notifications.length, 0);
  assert.equal(harness.attentionRequests(), 0);
});

test('native notification categories use generic copy and independent deduplication keys', () => {
  const harness = createHarness();
  const approval = {
    ...request,
    event: {
      ...request.event,
      type: 'approval.required' as const,
    },
    title: 'Approval needed',
  };

  harness.service.handle(request);
  harness.service.handle(request);
  harness.service.handle(approval);

  assert.equal(harness.notifications.length, 2);
  assert.equal(harness.attentionRequests(), 2);
  assert.deepEqual(
    harness.notifications.map((notification) => notification.options),
    [
      { title: 'Task completed', body: 'Compile the app' },
      { title: 'Approval needed', body: 'Compile the app' },
    ],
  );
});

test('native notification service bounds retained notifications and closes the oldest', () => {
  const harness = createHarness({ maxActiveNotifications: 2 });
  harness.service.handle(request);
  harness.service.handle({ ...request, event: { ...request.event, id: 'assistant-2' } });
  harness.service.handle({ ...request, event: { ...request.event, id: 'assistant-3' } });

  assert.equal(harness.notifications.length, 3);
  assert.equal(harness.notifications[0]!.closed, true);
  assert.equal(harness.notifications[1]!.closed, false);
  assert.equal(harness.notifications[2]!.closed, false);
});

test('native notification service rejects oversized IPC strings before delivery', () => {
  const harness = createHarness();
  harness.service.handle({
    ...request,
    event: { ...request.event, chatTitle: 'x'.repeat(2_001) },
  });

  assert.equal(harness.notifications.length, 0);
  assert.equal(harness.attentionRequests(), 0);
});

test('notification routes are consumed once by a recreated renderer window', () => {
  const routeService = new RouteService({
    store: { get: () => 'user-1' } as never,
    isOnboardingComplete: () => true,
  });

  routeService.setNextInitialRoute('/workspace/workspace-1/chat/chat-1');
  assert.equal(routeService.getInitialRoute(), '/workspace/workspace-1/chat/chat-1');
  assert.equal(routeService.getInitialRoute(), '/workspace');
});

test('the initial route never sends a user without Cairnly Cloud to /login', () => {
  const routeService = new RouteService({
    store: { get: () => null } as never,
    isOnboardingComplete: () => true,
  });

  assert.equal(routeService.getInitialRoute(), '/workspace');
  routeService.setNextInitialRoute('/workspace/workspace-1/chat/chat-1');
  assert.equal(routeService.getInitialRoute(), '/workspace/workspace-1/chat/chat-1');

  const onboarding = new RouteService({
    store: { get: () => null } as never,
    isOnboardingComplete: () => false,
  });
  assert.equal(onboarding.getInitialRoute(), '/onboarding');
});
