import type {
  DockControlCommand,
  DockControlCommandName,
  DockControlPanelOpenRequest,
  DockControlResult,
  DockControlResultOf,
  DockControlSuccessPayloads,
} from '@shared/surface-display-types';
import { getElectronAPI } from '@/lib/rpc';
import {
  addTerminalPanel,
  closeActiveMiniDockPanel,
  closeMiniDockPanel,
  focusMiniDockPanel,
  getActivePaneId,
  getChatDockApis,
  openFileInFilesPane,
  openNewMiniDockPanel,
  openUrlInBrowserPane,
  showPaneTool,
  togglePaneTool,
  type ChatPanelParams,
} from '@/chat-dock/dock-actions';
import type { PaneToolId } from '@/chat-dock/conversation-pane-state-store';
import { TOOL_PANEL_IDS } from '@/chat-dock/tool-panels';

let installed = false;

export function installDockControlListener(): void {
  if (installed) return;
  installed = true;
  const api = getElectronAPI();
  api.onDockControlCommand((command) => {
    api.sendDockControlResult(executeDockControlCommand(command));
  });
  api.onCloseActivePanel(() => {
    closeActiveMiniDockPanel();
  });
  api.onOpenNewPanel(() => {
    const browser = document.activeElement?.closest('[data-browser-panel]');
    if (browser) {
      browser.dispatchEvent(new CustomEvent('browser-new-tab'));
      return;
    }
    openNewMiniDockPanel();
  });
}

export function executeDockControlCommand(command: DockControlCommand): DockControlResult {
  try {
    switch (command.type) {
      case 'openPanel': {
        const paneId = resolvePaneForChat(command.paneId, command.workspaceId, command.chatId);
        if (!paneId) return failed(command, 'No active chat pane is available.');
        const opened = openRequestedPanel(paneId, command.panel);
        if (!opened.ok) return failed(command, opened.error, paneId);
        return succeeded(command, {
          paneId,
          panelId: opened.panelId,
          kind: command.panel.kind,
        });
      }
      case 'focusPanel': {
        const paneId = resolvePane(command.paneId);
        if (!paneId) return failed(command, 'No active chat pane is available.');
        if (!focusMiniDockPanel(paneId, command.panelId)) {
          return failed(command, 'Panel could not be focused.', paneId);
        }
        return succeeded(command, { paneId, panelId: command.panelId });
      }
      case 'closePanel': {
        const paneId = resolvePane(command.paneId);
        if (!paneId) return failed(command, 'No active chat pane is available.');
        if (!closeMiniDockPanel(paneId, command.panelId)) {
          return failed(command, 'Panel could not be closed.', paneId);
        }
        return succeeded(command, { paneId, panelId: command.panelId });
      }
      case 'openTerminal': {
        const paneId = resolvePane(command.paneId);
        if (!paneId) return failed(command, 'No active chat pane is available.');
        const panelId = addTerminalPanel(paneId, {
          attachPtyId: command.attachPtyId,
          terminalName: command.terminalName,
        });
        if (!panelId) return failed(command, 'Terminal panel could not be opened.', paneId);
        return succeeded(command, { paneId, panelId });
      }
      case 'focusTerminal': {
        const paneId = resolvePane(command.paneId);
        if (!paneId) return failed(command, 'No active chat pane is available.');
        if (!focusMiniDockPanel(paneId, command.panelId)) {
          return failed(command, 'Terminal panel could not be focused.', paneId);
        }
        return succeeded(command, { paneId, panelId: command.panelId });
      }
      case 'closeTerminal': {
        const paneId = resolvePane(command.paneId);
        if (!paneId) return failed(command, 'No active chat pane is available.');
        if (!closeMiniDockPanel(paneId, command.panelId)) {
          return failed(command, 'Terminal panel could not be closed.', paneId);
        }
        return succeeded(command, { paneId, panelId: command.panelId });
      }
      case 'showTool': {
        const paneId = resolvePane(command.paneId);
        if (!paneId) return failed(command, 'No active chat pane is available.');
        if (!showPaneTool(paneId, command.tool as PaneToolId)) {
          return failed(command, 'Tool panel could not be shown.', paneId);
        }
        return succeeded(command, { paneId });
      }
      case 'toggleTool': {
        const paneId = resolvePane(command.paneId);
        if (!paneId) return failed(command, 'No active chat pane is available.');
        if (!togglePaneTool(paneId, command.tool as PaneToolId)) {
          return failed(command, 'Tool panel could not be toggled.', paneId);
        }
        return succeeded(command, { paneId });
      }
      case 'openBrowserUrl': {
        const paneId = resolvePane(command.paneId);
        if (!paneId) return failed(command, 'No active chat pane is available.');
        if (!openUrlInBrowserPane(paneId, command.url)) {
          return failed(command, 'Browser panel could not be opened.', paneId);
        }
        return succeeded(command, { paneId });
      }
      case 'openFile': {
        const paneId = resolvePane(command.paneId);
        if (!paneId) return failed(command, 'No active chat pane is available.');
        if (!openFileInFilesPane(paneId, command.filePath)) {
          return failed(command, 'Files panel could not be opened.', paneId);
        }
        return succeeded(command, { paneId });
      }
    }
  } catch (error) {
    return failed(command, error instanceof Error ? error.message : String(error));
  }
}

type OpenRequestedPanelResult =
  | {
      ok: true;
      panelId?: string | null;
    }
  | {
      ok: false;
      error: string;
    };

function openRequestedPanel(
  paneId: string,
  request: DockControlPanelOpenRequest,
): OpenRequestedPanelResult {
  switch (request.kind) {
    case 'terminal': {
      const panelId = addTerminalPanel(paneId, {
        attachPtyId: request.attachPtyId,
        terminalName: request.terminalName,
      });
      return panelId
        ? { ok: true, panelId }
        : { ok: false, error: 'Terminal panel could not be opened.' };
    }
    case 'tool':
      return showPaneTool(paneId, request.tool as PaneToolId)
        ? { ok: true, panelId: TOOL_PANEL_IDS[request.tool as PaneToolId] }
        : { ok: false, error: 'Tool panel could not be opened.' };
    case 'browser': {
      const panelId = openUrlInBrowserPane(paneId, request.url, {
        activate: request.background !== true,
      });
      return panelId
        ? { ok: true, panelId }
        : { ok: false, error: 'Browser panel could not be opened.' };
    }
    case 'file':
      return openFileInFilesPane(paneId, request.filePath)
        ? { ok: true, panelId: TOOL_PANEL_IDS.files }
        : { ok: false, error: 'Files panel could not be opened.' };
  }
}

function resolvePane(paneId: string | null | undefined): string | null {
  return paneId ?? getActivePaneId();
}

/**
 * Where an agent-originated panel should open.
 *
 * The chat is authoritative: it comes from the runtime's routing headers, so it
 * always identifies the chat that actually made the tool call. Falling straight
 * back to the active pane would open a background chat's browser tab in
 * whichever pane the user happened to be looking at.
 *
 * The active pane remains the fallback for commands with no chat (user-driven
 * ones) and for a chat whose pane is not currently open.
 */
function livePaneForChat(workspaceId: string, chatId: string): string | null {
  for (const panel of getChatDockApis().flatMap(api => api.panels)) {
    const p = panel.params as ChatPanelParams | undefined;
    if (p?.workspaceId === workspaceId && p?.chatId === chatId) return panel.id;
  }
  return null;
}

function resolvePaneForChat(
  paneId: string | null | undefined,
  workspaceId: string | null | undefined,
  chatId: string | null | undefined,
): string | null {
  if (paneId) return paneId;
  if (workspaceId && chatId) {
    // Resolve against the live dock, NOT the persisted pane-state store: that
    // store keeps entries for panes closed in this and previous sessions, so a
    // by-chat lookup there can return a long-dead pane whose mini-dock has no
    // api to open into (the "Browser panel could not be opened" bug). A
    // background chat with no pane on screen has nowhere to show a tab, so this
    // returns null (→ a clear "no pane" error) rather than a dead pane or
    // hijacking the pane the user is actually looking at.
    return livePaneForChat(workspaceId, chatId);
  }
  return getActivePaneId();
}

function commandId(command: DockControlCommand): string {
  return command.commandId ?? `${command.type}:untracked`;
}

function succeeded<TName extends DockControlCommandName>(
  command: Extract<DockControlCommand, { type: TName }>,
  payload: DockControlSuccessPayloads[TName],
): DockControlResultOf<TName> {
  return {
    commandId: commandId(command),
    type: command.type,
    ok: true,
    ...payload,
  };
}

function failed<TName extends DockControlCommandName>(
  command: Extract<DockControlCommand, { type: TName }>,
  error: string,
  paneId?: string | null,
): DockControlResultOf<TName> {
  return {
    commandId: commandId(command),
    type: command.type,
    ok: false,
    paneId,
    error,
  };
}
