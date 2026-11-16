import { ipcMain, type BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { IPC } from '../../../shared/channels.js';
import type {
  DockControlCommand,
  DockControlCommandInput,
  DockControlCommandName,
  DockControlResult,
  DockControlResultOf,
} from '../../../shared/surface-display-types.js';

type PendingDockCommand = {
  resolve: (result: DockControlResult) => void;
  timer: NodeJS.Timeout;
};

export class RendererSurfaceController {
  private readonly pending = new Map<string, PendingDockCommand>();

  constructor(private readonly getWindow: () => BrowserWindow | null) {
    ipcMain.on(IPC.dockControlResult, (_event, result: DockControlResult) => {
      this.resolve(result);
    });
  }

  send<TName extends DockControlCommandName>(
    input: DockControlCommandInput<TName>,
    timeoutMs = 5_000,
  ): Promise<DockControlResultOf<TName>> {
    const commandId = input.commandId ?? randomUUID();
    // Spreading a generic union loses the discriminant, so TypeScript cannot
    // see that adding `commandId` yields this same member of the union.
    const command = { ...input, commandId } as unknown as DockControlCommandOfName<TName>;
    const win = this.getWindow();
    if (!win || win.isDestroyed()) {
      return Promise.resolve(failedResult(command, 'No renderer window is available.'));
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(commandId);
        resolve(failedResult(command, 'Renderer dock command timed out.'));
      }, timeoutMs);
      // The map holds resolvers for every command type at once, so it is typed
      // against the union. `commandId` is what correlates a reply with its
      // request, and the renderer echoes it back untouched — so the result
      // handed to this resolver is the one for `TName`, which the signature
      // alone cannot express.
      this.pending.set(commandId, {
        resolve: resolve as (result: DockControlResult) => void,
        timer,
      });
      try {
        win.webContents.send(IPC.dockControlCommand, command);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(commandId);
        resolve(failedResult(command, error instanceof Error ? error.message : String(error)));
      }
    });
  }

  private resolve(result: DockControlResult): void {
    const pending = this.pending.get(result.commandId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(result.commandId);
    pending.resolve(result);
  }
}

type DockControlCommandOfName<TName extends DockControlCommandName> =
  Extract<DockControlCommand, { type: TName }>;

function failedResult<TName extends DockControlCommandName>(
  command: DockControlCommandOfName<TName>,
  error: string,
): DockControlResultOf<TName> {
  return {
    commandId: command.commandId ?? '',
    type: command.type,
    ok: false,
    error,
  };
}
