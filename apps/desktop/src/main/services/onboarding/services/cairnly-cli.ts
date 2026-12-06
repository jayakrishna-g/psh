/**
 * Cairnly CLI onboarding service — thin adapter over extensions/cairnly-cli.
 */
import type { OnboardingCapabilityService, OnboardingItemStatusResult } from '../types.js';
import { cairnlyCliExtension } from './extensions/cairnly-cli.js';
import { createExtensionContext } from './extensions/orchestrator.js';

const ctx = createExtensionContext();

export function createCairnlyCliService(): OnboardingCapabilityService {
  return {
    itemId: 'cairnly-cli',

    async getStatus(): Promise<OnboardingItemStatusResult> {
      const result = await cairnlyCliExtension.detect(ctx);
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
        return { ok: true, message: 'Cairnly CLI status refreshed.' };
      }
      if (request.actionId === 'install') {
        return cairnlyCliExtension.install(ctx);
      }
      return { ok: false, message: `Unsupported Cairnly CLI action "${request.actionId}".` };
    },
  };
}
