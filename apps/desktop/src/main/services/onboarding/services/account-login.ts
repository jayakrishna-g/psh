import type { OnboardingCapabilityService, OnboardingItemStatusResult, OnboardingServiceContext } from '../types.js';

function loginStatus(context: OnboardingServiceContext): OnboardingItemStatusResult {
  const debug = context.orchestrator.getDebugInfo();
  const user = debug.user;
  const runtimeReady = debug.runtime.runtimeStatus === 'ready' && Boolean(debug.runtime.runtimeUrl);

  return {
    status: user ? 'complete' : runtimeReady ? 'pending' : 'blocked',
    detail: user
      ? `You're signed in as ${user.username || 'user'}.`
      : runtimeReady
        ? "We're ready — let's get you signed in."
        : "We're still getting the runtime ready. Hang tight.",
    error: null,
    metadata: {
      authenticated: Boolean(user),
      userName: user?.username ?? null,
      runtimeReady,
    },
    actions: [
      {
        id: 'login',
        label: user ? 'Signed in' : 'Sign in',
        kind: 'start',
        disabled: Boolean(user) || !runtimeReady,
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
        const result = await context.orchestrator.ensureAppRuntime();
        if (result.authenticated) {
          return { ok: true, message: 'Already signed in.' };
        }
        return { ok: false, message: 'Sign in using the button below.' };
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
