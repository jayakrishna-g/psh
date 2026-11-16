import { ipcMain, app } from 'electron';
import { join } from 'node:path';
import { IPC } from '../../shared/channels.js';
import { MrCheckoutService, type CheckoutMrRequest } from '../services/git/checkout-mr.js';
import { RuntimeHostGitTransport } from '../services/git/runtime.js';
import type { SSHService } from '../ssh/service.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import type { SpaceRuntimeOwner } from '../../shared/space-types.js';
import { MrWorkspaceAttachmentService, type AttachMrWorkspaceRequest } from '../services/git/attach-mr-workspace.js';

export type MrCheckoutTarget = {
  hostId?: string;
  label: string;
  kind: 'local' | 'ssh';
  connected?: boolean;
};

export function registerMrCheckoutIpc(sshService: SSHService, orchestrator: Orchestrator): void {
  const runtime = new RuntimeHostGitTransport(orchestrator, sshService);
  // Passed only for discovery of old Desktop checkouts. New paths belong to Runtime.
  const service = new MrCheckoutService(
    runtime,
    join(app.getPath('userData'), 'mr-checkouts'),
  );
  const attachment = new MrWorkspaceAttachmentService(runtime, orchestrator, sshService);
  ipcMain.handle(IPC.mrCheckoutAttach, (_event, request: AttachMrWorkspaceRequest) => attachment.attach(request));
  ipcMain.handle(IPC.mrCheckoutStart, async (_event, request: CheckoutMrRequest & { hostId?: string }) => {
    const { hostId, ...checkout } = request;
    const result = await service.start(checkout, hostId);
    return { ...result, hostId: hostId ?? null, remote: hostId !== undefined };
  });
  ipcMain.handle(IPC.mrCheckoutCleanup, async (_event, args: { checkoutId: string; hostId?: string; owner: SpaceRuntimeOwner }) => {
    await service.cleanup(args.checkoutId, args.hostId, args.owner);
    return { ok: true };
  });
  ipcMain.handle(IPC.mrCheckoutList, async (_event, args?: { hostId?: string; cloneUrl?: string }) =>
    service.list(args?.hostId, args?.cloneUrl),
  );
  ipcMain.handle(IPC.mrCheckoutTargets, async (): Promise<MrCheckoutTarget[]> => {
    const targets: MrCheckoutTarget[] = [{ kind: 'local', label: 'This computer' }];
    for (const host of sshService.listHosts()) {
      targets.push({ hostId: host.id, label: host.label, kind: 'ssh', connected: host.connected });
    }
    return targets;
  });
}
