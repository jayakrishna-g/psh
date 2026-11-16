import { parseWorkspaceDeepLink } from './workspace-open.js';

export type EarlyWorkspaceOpenEvent = {
  kind: 'url' | 'file';
  value: string;
};

export type WorkspaceOpenEvent = {
  preventDefault(): void;
};

export type WorkspaceOpenEventSource = {
  on(eventName: string, listener: (event: WorkspaceOpenEvent, value: string) => void): unknown;
  removeListener(eventName: string, listener: (event: WorkspaceOpenEvent, value: string) => void): unknown;
};

export function bufferWorkspaceOpenEvents(
  eventSource: WorkspaceOpenEventSource,
  workspaceUrlScheme: string,
): { stop(): EarlyWorkspaceOpenEvent[] } {
  const events: EarlyWorkspaceOpenEvent[] = [];
  const onOpenUrl = (event: WorkspaceOpenEvent, url: string): void => {
    if (!parseWorkspaceDeepLink(url, workspaceUrlScheme)) return;
    event.preventDefault();
    events.push({ kind: 'url', value: url });
  };
  const onOpenFile = (event: WorkspaceOpenEvent, filePath: string): void => {
    event.preventDefault();
    events.push({ kind: 'file', value: filePath });
  };

  eventSource.on('open-url', onOpenUrl);
  eventSource.on('open-file', onOpenFile);

  return {
    stop: () => {
      eventSource.removeListener('open-url', onOpenUrl);
      eventSource.removeListener('open-file', onOpenFile);
      return events.splice(0);
    },
  };
}
