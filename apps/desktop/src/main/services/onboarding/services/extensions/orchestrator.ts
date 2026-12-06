/**
 * Extension Orchestrator
 *
 * Coordinates all extension providers: runs detection, triggers install,
 * checks login status, and triggers login flows. Each provider is
 * independent — a failure in one doesn't block others.
 */

import type {
  ExtensionProvider,
  ExtensionContext,
  ExtensionDetectResult,
  ExtensionInstallResult,
  ExtensionLoginStatus,
  ExtensionLoginResult,
} from './types.js';

import { cairnlyCliExtension } from './cairnly-cli.js';
import { vscodeExtension } from './vscode-extension.js';
import { gitlabExtension } from './gitlab.js';

/* ─── Aggregate types ─── */

export type ExtensionOverview = ExtensionDetectResult & {
  loginStatus?: ExtensionLoginStatus;
};

export type ExtensionOrchestrationResult = {
  extensions: ExtensionOverview[];
  allInstalled: boolean;
  hasLoginPending: boolean;
};

/* ─── Ordered provider list ─── */

const ALL_PROVIDERS: ExtensionProvider[] = [
  cairnlyCliExtension,
  vscodeExtension,
  gitlabExtension,
];

/* ─── Orchestrator ─── */

export class ExtensionOrchestrator {
  private providers: ExtensionProvider[];
  private ctx: ExtensionContext;

  constructor(ctx: ExtensionContext, providers?: ExtensionProvider[]) {
    this.ctx = ctx;
    this.providers = providers ?? ALL_PROVIDERS;
  }

  /** Update the shared provider context. */
  updateContext(patch: Partial<ExtensionContext>): void {
    this.ctx = { ...this.ctx, ...patch };
  }

  /** Detect all extensions + login statuses. */
  async detectAll(): Promise<ExtensionOrchestrationResult> {
    const extensions: ExtensionOverview[] = [];

    for (const provider of this.providers) {
      const detect = await provider.detect(this.ctx);
      let login: ExtensionLoginStatus | undefined;
      if (provider.loginStatus && detect.status === 'installed') {
        login = await provider.loginStatus(this.ctx);
      }
      extensions.push({ ...detect, loginStatus: login });
    }

    return this.summarize(extensions);
  }

  /** Detect a single extension by id. */
  async detectOne(extensionId: string): Promise<ExtensionOverview | null> {
    const provider = this.providers.find((p) => p.id === extensionId);
    if (!provider) return null;

    const detect = await provider.detect(this.ctx);
    let login: ExtensionLoginStatus | undefined;
    if (provider.loginStatus && detect.status === 'installed') {
      login = await provider.loginStatus(this.ctx);
    }
    return { ...detect, loginStatus: login };
  }

  /** Install a single extension by id. */
  async install(extensionId: string): Promise<ExtensionInstallResult> {
    const provider = this.providers.find((p) => p.id === extensionId);
    if (!provider) return { ok: false, message: `Unknown extension "${extensionId}".` };
    return provider.install(this.ctx);
  }

  /** Trigger login for a single extension by id. */
  async login(extensionId: string): Promise<ExtensionLoginResult> {
    const provider = this.providers.find((p) => p.id === extensionId);
    if (!provider) return { ok: false, message: `Unknown extension "${extensionId}".` };
    if (!provider.login) return { ok: false, message: `${provider.label} does not support login.` };
    return provider.login(this.ctx);
  }

  /** Get login status for a single extension. */
  async getLoginStatus(extensionId: string): Promise<ExtensionLoginStatus | null> {
    const provider = this.providers.find((p) => p.id === extensionId);
    if (!provider?.loginStatus) return null;
    return provider.loginStatus(this.ctx);
  }

  /** Get all registered provider metadata (for UI listing). */
  getProviders(): Array<{ id: string; label: string; experimental: boolean; hasLogin: boolean }> {
    return this.providers.map((p) => ({
      id: p.id,
      label: p.label,
      experimental: p.experimental,
      hasLogin: Boolean(p.loginStatus),
    }));
  }

  /* ─── Internals ─── */

  private summarize(extensions: ExtensionOverview[]): ExtensionOrchestrationResult {
    const allInstalled = extensions.every((e) => e.status === 'installed' || e.status === 'unavailable');
    const hasLoginPending = extensions.some(
      (e) => e.loginStatus && !e.loginStatus.authenticated && !e.loginStatus.blocked,
    );
    return { extensions, allInstalled, hasLoginPending };
  }
}

export function createExtensionContext(): ExtensionContext {
  return {};
}
