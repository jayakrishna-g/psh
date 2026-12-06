import { ipcMain } from 'electron';
import type Store from 'electron-store';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runtimeJson } from 'cairnly-runtime-bindings/node';
import { IPC } from '../../shared/channels.js';
import type { SpaceRuntimeOwner } from '../../shared/space-types.js';
import {
  isExplorationWorkspaceCategory,
  type ExplorationWorkspaceCategory,
} from '../../shared/workspace-types.js';
import {
  nextExplorationWorkspaceLabel,
  type DesktopStoreSchema,
} from '../config/store.js';
import { writeExplorationWorkspaceTemplate } from '../workspace-templates/exploration/index.js';
import { installWorkspaceTemplateSkills } from '../workspace-templates/exploration/skills.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';

const DEFAULT_WORKSPACE_ROOT = join(homedir(), '.cairnly-workspaces');

function rememberRecentFolder(store: Store<DesktopStoreSchema>, folder: string): void {
  const recent = store.get('recentFolders') ?? [];
  store.set('recentFolders', [folder, ...recent.filter((f) => f !== folder)].slice(0, 10));
}

export function registerExplorationWorkspaceIpc(
  orchestrator: Orchestrator,
  store: Store<DesktopStoreSchema>,
): void {
  ipcMain.handle(IPC.ensureDefaultWorkspace, async (
    _event,
    request?: { category?: ExplorationWorkspaceCategory | null; owner: SpaceRuntimeOwner },
  ) => {
    const owner = request?.owner;
    if (!owner || typeof owner.accountId !== 'string' || !owner.accountId.trim()
      || typeof owner.runtimeUrl !== 'string' || !owner.runtimeUrl.trim()
      || !Number.isSafeInteger(owner.generation) || owner.generation < 0) {
      throw new Error('Runtime action owner is missing or invalid. Refresh this Space and try again.');
    }
    const accountIsCurrent = orchestrator.captureWorkspaceAttachmentScope('local', owner.accountId);
    const isCurrent = () => {
      const connection = orchestrator.getLocalRuntimeConnection();
      return accountIsCurrent() && connection.connected
        && connection.runtimeUrl === owner.runtimeUrl && connection.generation === owner.generation;
    };
    const assertCurrent = () => {
      if (!isCurrent()) throw new Error('Starter-pack creation was superseded. Refresh this Space and try again.');
    };
    assertCurrent();
    const category = isExplorationWorkspaceCategory(request?.category)
      ? request.category
      : 'general';
    await mkdir(DEFAULT_WORKSPACE_ROOT, { recursive: true });
    assertCurrent();
    const workspaceRoot = join(DEFAULT_WORKSPACE_ROOT, randomUUID());
    await mkdir(workspaceRoot, { recursive: true });
    try {
      assertCurrent();
      await writeExplorationWorkspaceTemplate(workspaceRoot, category, { runtimeUrl: owner.runtimeUrl });
      assertCurrent();
      const label = nextExplorationWorkspaceLabel(store.get('workspaces') ?? [], category);
      const result = await orchestrator.attachLocalWorkspace(workspaceRoot, owner.runtimeUrl, label, isCurrent, { explorationCategory: category });
      assertCurrent();
      rememberRecentFolder(store, workspaceRoot);
      let unavailableSkills: string[] = [];
      let upgradeRequiredSkills: string[] = [];
      try {
        const installResult = await installWorkspaceTemplateSkills({
          runtimeUrl: owner.runtimeUrl,
          workspaceId: result.workspaceId,
          workspaceRoot,
          install: (runtimeUrl, path, options) => {
            // Reading the manifest is asynchronous; revalidate immediately
            // before each install rather than reusing an old account's intent.
            assertCurrent();
            return runtimeJson(runtimeUrl, path, options);
          },
        });
        unavailableSkills = installResult.unavailable;
        upgradeRequiredSkills = installResult.upgradeRequired;
        if (installResult.failures.length > 0) {
          console.warn('Some exploration workspace skills failed to install', installResult.failures);
        }
      } catch (error) {
        if (isCurrent()) console.warn('Failed to install exploration workspace skills', error);
      }
      assertCurrent();
      return { ...result, unavailableSkills, upgradeRequiredSkills };
    } catch (error) {
      // Template application/registration may already have committed files.
      // Never remove them or move project focus during recovery.
      throw new Error(`Workspace setup did not finish at ${workspaceRoot}. Reopen that folder from its Space to continue.`, { cause: error });
    }
  });
}
