import type { OnboardingCapabilityService } from '../types.js';

export function createWelcomeService(): OnboardingCapabilityService {
  return {
    itemId: 'welcome',
    async getStatus() {
      return {
        status: 'complete',
        detail: 'Ready to set up the desktop experience.',
        actions: [],
        metadata: {},
      };
    },
  };
}
