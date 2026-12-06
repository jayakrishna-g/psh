import type { OnboardingCapabilityService, OnboardingItemStatusResult, OnboardingServiceContext } from '../types.js';

function loginStatus(context: OnboardingServiceContext): OnboardingItemStatusResult {
  const debug = context.orchestrator.getDebugInfo();
  const cloud = context.orchestrator.getCloudAccountStatus();
  const account = cloud.account;
  const runtimeReady = debug.runtime.runtimeStatus === 'ready' && Boolean(debug.runtime.runtimeUrl);
  const accountName = account?.username || account?.email || 'your account';

  // Cairnly Cloud is optional: this item never blocks onboarding. It is complete
  // once connected, skipped when this build has no cloud sign-in, and pending
  // (skippable) otherwise.
  return {
    status: account ? 'complete' : runtimeReady && !cloud.available ? 'skipped' : 'pending',
    detail: account
      ? `You're connected to Cairnly Cloud as ${accountName}.`
      : !runtimeReady
        ? "We're still getting the runtime ready. Hang tight."
        : cloud.available
          ? 'Connect to Cairnly Cloud, or skip and connect later in Settings.'
          : 'Cairnly Cloud is not available in this build.',
    error: null,
    metadata: {
      cloudConnected: Boolean(account),
      cloudAvailable: cloud.available,
      userName: account?.username ?? null,
      runtimeReady,
    },
    actions: [
      {
        id: 'login',
        label: account ? 'Connected' : 'Connect',
        kind: 'start',
        disabled: Boolean(account) || !runtimeReady || !cloud.available,
        variant: 'default',
      },
    ],
  };
}

function isNetworkError(message: string): boolean {
  return /fetch|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network|socket hang up/i.test(message);
}

export function createAccountLoginService(context: OnboardingServiceContext): OnboardingCapabilityService {
  return {
    itemId: 'account-login',
    async getStatus() {
      return loginStatus(context);
    },
    async runAction(request) {
      if (request.actionId === 'check') {
        return { ok: true, message: 'Login status refreshed.' };
      }
      if (request.actionId !== 'login') {
        return { ok: false, message: `Unsupported action "${request.actionId}".` };
      }
      try {
        await context.orchestrator.ensureAppRuntime();
        if (context.orchestrator.isCloudConnected()) {
          return { ok: true, message: 'Already connected to Cairnly Cloud.' };
        }
        return { ok: false, message: 'Connect to Cairnly Cloud using the button below.' };
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Login failed.';
        if (isNetworkError(msg)) {
          return {
            ok: false,
            message: 'Could not reach the authentication server. Check your network connection and try again.',
          };
        }
        return { ok: false, message: msg };
      }
    },
  };
}
