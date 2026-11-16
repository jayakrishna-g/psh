/**
 * VS Code extension onboarding service — thin adapter over extensions/vscode-extension.
 */
import type { OnboardingCapabilityService, OnboardingItemStatusResult } from '../types.js';
import { vscodeExtension } from './extensions/vscode-extension.js';
import { createExtensionContext } from './extensions/orchestrator.js';

const ctx = createExtensionContext();

export function createVSCodeExtensionService(): OnboardingCapabilityService {
  return {
    itemId: 'vscode-extension',

    async getStatus(): Promise<OnboardingItemStatusResult> {
      const result = await vscodeExtension.detect(ctx);
      const installed = result.status === 'installed';
      const outdated = result.status === 'outdated';
      return {
        status: installed ? 'complete' : 'pending',
        detail: result.detail,
        metadata: {
          ...result.meta,
          version: result.version,
          installCommand: result.installCommand,
        },
        actions: [
          { id: 'check', label: 'Check', kind: 'check', variant: 'ghost' },
          {
            id: 'install',
            label: installed ? 'Re-install' : outdated ? 'Update' : 'Install',
            kind: 'install',
            command: result.installCommand,
            disabled: !result.canInstall,
            reason: result.installBlockedReason,
            variant: 'outline',
          },
        ],
      };
    },

    async runAction(request) {
      if (request.actionId === 'check') {
        return { ok: true, message: 'VS Code extension status refreshed.' };
      }
      if (request.actionId === 'install') {
        return vscodeExtension.install(ctx);
      }
      return { ok: false, message: `Unsupported VS Code extension action "${request.actionId}".` };
    },
  };
}
