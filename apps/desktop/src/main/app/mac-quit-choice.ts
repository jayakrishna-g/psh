import type { MessageBoxOptions } from 'electron';

export type MacQuitAction = 'keep-running' | 'quit' | 'cancel';

export function macQuitChoiceOptions(
  appName: string,
  backgroundAvailable: boolean,
): MessageBoxOptions {
  if (!backgroundAvailable) {
    return {
      type: 'warning',
      title: `Quit ${appName}`,
      message: `Quit ${appName} completely?`,
      detail: 'The menu bar icon is unavailable, so the app cannot remain discoverable in the background. Running chats and the local Runtime will stop.',
      buttons: ['Quit Completely', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
  }

  return {
    type: 'question',
    title: `Quit ${appName}`,
    message: `Keep ${appName} running in the background?`,
    detail: `Running chats and the local Runtime can continue. Use the menu bar icon to reopen ${appName} or quit it completely.`,
    buttons: ['Keep Running in Background', 'Quit Completely', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  };
}

export function macQuitActionForResponse(
  response: number,
  backgroundAvailable: boolean,
): MacQuitAction {
  if (backgroundAvailable) {
    if (response === 0) return 'keep-running';
    if (response === 1) return 'quit';
    return 'cancel';
  }
  return response === 0 ? 'quit' : 'cancel';
}
