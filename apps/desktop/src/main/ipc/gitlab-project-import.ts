import { ipcMain } from 'electron';

import { IPC } from '../../shared/channels.js';
import {
  GitlabProjectImportService,
  type ImportGitlabProjectRequest,
} from '../services/git/import-gitlab-project.js';
import { RuntimeHostGitTransport } from '../services/git/runtime.js';
import type { SSHService } from '../ssh/service.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';

type ImportRequest = ImportGitlabProjectRequest;

function parseImportRequest(value: unknown): ImportRequest {
  if (!value || typeof value !== 'object')
    throw new Error('Import request is required.');
  const input = value as Record<string, unknown>;
  const required = [
    'configuredGitlabUrl',
    'cloneUrl',
    'cloneRoot',
    'projectPath',
    'projectName',
    'token',
  ] as const;
  for (const key of required) {
    if (typeof input[key] !== 'string' || !input[key].trim()) {
      throw new Error(`${key} is required.`);
    }
  }
  const strings = Object.fromEntries(
    required.map((key) => [key, (input[key] as string).trim()]),
  ) as Omit<ImportRequest, 'target' | 'owner'>;
  const owner = input.owner as Partial<ImportRequest['owner']> | null;
  if (!owner || typeof owner !== 'object'
    || typeof owner.accountId !== 'string' || !owner.accountId.trim()
    || typeof owner.runtimeUrl !== 'string' || !owner.runtimeUrl.trim()
    || typeof owner.generation !== 'number' || !Number.isSafeInteger(owner.generation) || owner.generation < 0) {
    throw new Error('A current import owner is required.');
  }
  const owned = { ...strings, owner: { accountId: owner.accountId.trim(), runtimeUrl: owner.runtimeUrl.trim(), generation: owner.generation } };
  const rawTarget = input.target;
  if (!rawTarget || typeof rawTarget !== 'object') {
    throw new Error('Import target is required.');
  }
  const target = rawTarget as Record<string, unknown>;
  if (target.kind === 'local') return { ...owned, target: { kind: 'local' } };
  if (
    target.kind !== 'ssh' ||
    typeof target.hostId !== 'string' ||
    !target.hostId.trim()
  ) {
    throw new Error('A valid import target is required.');
  }
  return {
    ...owned,
    target: { kind: 'ssh', hostId: target.hostId.trim() },
  };
}

export function registerGitlabProjectImportIpc(
  sshService: SSHService,
  orchestrator: Orchestrator,
): void {
  const service = new GitlabProjectImportService(
    new RuntimeHostGitTransport(orchestrator, sshService), orchestrator, sshService,
  );
  ipcMain.handle(IPC.gitlabProjectImport, async (_event, payload: unknown) => {
    return service.create(parseImportRequest(payload));
  });
}
