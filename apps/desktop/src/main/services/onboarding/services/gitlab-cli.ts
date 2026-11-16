/**
 * GitLab CLI + login onboarding services — thin adapters over extensions/gitlab.
 */
import type { OnboardingCapabilityService, OnboardingItemStatusResult } from '../types.js';
import { gitlabExtension } from './extensions/gitlab.js';
import { createExtensionContext } from './extensions/orchestrator.js';

const ctx = createExtensionContext();

export function createGitLabCliService(): OnboardingCapabilityService {
  return {
    itemId: 'gitlab-cli',

    async getStatus(): Promise<OnboardingItemStatusResult> {
      const result = await gitlabExtension.detect(ctx);
      const installed = result.status === 'installed';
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
            label: installed ? 'Installed' : 'Install',
            kind: 'install',
            command: result.installCommand,
            disabled: installed || !result.canInstall,
            reason: result.installBlockedReason,
            variant: 'outline',
          },
        ],
      };
    },

    async runAction(request) {
      if (request.actionId === 'check') {
        return { ok: true, message: 'GitLab CLI status refreshed.' };
      }
      if (request.actionId === 'install') {
        return gitlabExtension.install(ctx);
      }
      return { ok: false, message: `Unsupported GitLab CLI action "${request.actionId}".` };
    },
  };
}

export function createGitLabLoginService(): OnboardingCapabilityService {
  return {
    itemId: 'gitlab-login',

    async getStatus(): Promise<OnboardingItemStatusResult> {
      const loginSt = await gitlabExtension.loginStatus!(ctx);
      return {
        status: loginSt.authenticated ? 'complete' : loginSt.blocked ? 'blocked' : 'pending',
        detail: loginSt.detail,
        metadata: {
          authenticated: loginSt.authenticated,
          loginCommand: loginSt.loginCommand,
        },
        actions: [
          {
            id: 'login',
            label: 'Login',
            kind: 'terminal',
            command: loginSt.loginCommand,
            disabled: loginSt.blocked || loginSt.authenticated,
            variant: 'outline',
          },
          { id: 'check', label: 'Check status', kind: 'check', variant: 'ghost' },
        ],
      };
    },

    async runAction(request) {
      if (request.actionId === 'check') {
        return { ok: true, message: 'GitLab login status refreshed.' };
      }
      if (request.actionId === 'login') {
        const result = await gitlabExtension.login!(ctx);
        return {
          ok: result.ok,
          message: result.message,
          terminalCommand: result.terminalCommand,
        };
      }
      return { ok: false, message: `Unsupported GitLab login action "${request.actionId}".` };
    },
  };
}
