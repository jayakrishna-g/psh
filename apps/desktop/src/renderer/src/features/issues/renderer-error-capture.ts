import { reportIssue } from './issue-store';
import { notificationCopy } from '@/features/notifications/notification-copy';

let installed = false;

export function installRendererIssueCapture(): void {
  if (installed) return;
  installed = true;

  window.addEventListener('error', (event) => {
    const message = event.error instanceof Error
      ? event.error.message
      : event.message || notificationCopy.runtime.interfaceErrorMessage;

    void reportIssue({
      dedupeKey: 'renderer:diagnostic:window-error',
      source: 'renderer',
      severity: 'error',
      title: notificationCopy.runtime.interfaceErrorTitle,
      message,
      details: {
        diagnosticOnly: true,
        capture: 'window.error',
        filename: event.filename,
        line: event.lineno,
        column: event.colno,
        stack: event.error instanceof Error ? event.error.stack : undefined,
      },
      presentation: { surface: 'diagnostic' },
      retryable: false,
      actions: [{ id: 'issue.dismiss', label: notificationCopy.common.dismiss }],
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const message = reason instanceof Error
      ? reason.message
      : String(reason ?? notificationCopy.runtime.unhandledPromiseRejection);

    void reportIssue({
      dedupeKey: 'renderer:diagnostic:unhandled-rejection',
      source: 'renderer',
      severity: 'error',
      title: notificationCopy.runtime.unexpectedInterfaceFailureTitle,
      message,
      details: {
        diagnosticOnly: true,
        capture: 'unhandledrejection',
        stack: reason instanceof Error ? reason.stack : undefined,
      },
      presentation: { surface: 'diagnostic' },
      retryable: false,
      actions: [{ id: 'issue.dismiss', label: notificationCopy.common.dismiss }],
    });
  });
}
