/**
 * psh CLI onboarding service — thin adapter over extensions/psh-cli.
 */
import type { OnboardingCapabilityService, OnboardingItemStatusResult } from '../types.js';
import { pshCliExtension } from './extensions/psh-cli.js';
import { createExtensionContext } from './extensions/orchestrator.js';

const ctx = createExtensionContext();

export function createPshCliService(): OnboardingCapabilityService {
  return {
    itemId: 'psh-cli',

    async getStatus(): Promise<OnboardingItemStatusResult> {
      const result = await pshCliExtension.detect(ctx);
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
        return { ok: true, message: 'psh CLI status refreshed.' };
      }
      if (request.actionId === 'install') {
        return pshCliExtension.install(ctx);
      }
      return { ok: false, message: `Unsupported psh CLI action "${request.actionId}".` };
    },
  };
}
