import { ipcRenderer } from 'electron';

const COMMAND_EVENT = 'cairnly-desktop-embed-command';

type DesktopEmbedCommand =
  | { type: 'mode'; mode: 'code' | 'chat' }
  | { type: 'navigation'; direction: 'back' | 'forward' }
  | { type: 'login' }
  | { type: 'settings' }
  | { type: 'theme'; mode: 'light' | 'dark' };

function isCommand(value: unknown): value is DesktopEmbedCommand {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<DesktopEmbedCommand>;
  if (candidate.type === 'mode') {
    return candidate.mode === 'code' || candidate.mode === 'chat';
  }
  if (candidate.type === 'navigation') {
    return candidate.direction === 'back' || candidate.direction === 'forward';
  }
  if (candidate.type === 'login') {
    return true;
  }
  if (candidate.type === 'settings') {
    return true;
  }
  if (candidate.type === 'theme') {
    return candidate.mode === 'light' || candidate.mode === 'dark';
  }
  return false;
}

function sendToHost(command: unknown): void {
  if (!isCommand(command)) return;
  ipcRenderer.sendToHost(COMMAND_EVENT, command);
}

window.addEventListener(COMMAND_EVENT, (event) => {
  sendToHost((event as CustomEvent<unknown>).detail);
});

window.addEventListener('message', (event) => {
  const data = event.data as { source?: unknown; command?: unknown } | null;
  if (!data || data.source !== COMMAND_EVENT) return;
  sendToHost(data.command);
});
