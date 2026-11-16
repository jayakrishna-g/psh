/**
 * Zod CLI onboarding service — thin adapter over extensions/zod-cli.
 */
import type { OnboardingCapabilityService, OnboardingItemStatusResult } from '../types.js';
import { zodCliExtension } from './extensions/zod-cli.js';
import { createExtensionContext } from './extensions/orchestrator.js';

const ctx = createExtensionContext();

export function createZodCliService(): OnboardingCapabilityService {
  return {
    itemId: 'zod-cli',

    async getStatus(): Promise<OnboardingItemStatusResult> {
      const result = await zodCliExtension.detect(ctx);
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
        return { ok: true, message: 'Zod CLI status refreshed.' };
      }
      if (request.actionId === 'install') {
        return zodCliExtension.install(ctx);
      }
      return { ok: false, message: `Unsupported Zod CLI action "${request.actionId}".` };
    },
  };
}
