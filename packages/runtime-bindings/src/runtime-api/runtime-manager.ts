/**
 * RuntimeManager — runtime lifecycle and metadata fetching.
 *
 * Ensures the runtime daemon is running, fetches modes/models/LLMs/MCP servers
 * in parallel, and supports restart.
 */
import type { RuntimeCliAdapter } from '../node-runtime/runtime-cli.js';
import {
  fetchCloudAccount,
  fetchLocalProfile,
  fetchModels,
  fetchStoreLlms,
  fetchStoreMcpServers,
  isVersionIncompatibleError,
  resolveComposerPreferences,
} from './api.js';
import { configureRuntimeAuthToken } from '../core/runtime-auth.js';
import type {
  AuthUser,
  ComposerPreferences,
  LocalProfile,
  ModelInfo,
  ResolveComposerPayload,
  StoreLlm,
  StoreMcpServer,
} from '../core/types.js';

export type RuntimeInitResult = {
  runtimeUrl: string;
  /** The local profile (`GET /api/profile`): the identity that owns local data.
   *  Null only when the request failed. */
  profile: LocalProfile | null;
  /** The connected Cairnly Cloud account, or null when not connected. */
  user: AuthUser | null;
  /** False when this build has no Cairnly Cloud sign-in configured. */
  cloudConfigured: boolean;
  /** True when the cloud account request rejected (network error), false when
   *  it fulfilled (401 → null, 503 → not configured, or 200 → user). */
  userFetchFailed: boolean;
  resolved: ResolveComposerPayload | null;
  models: ModelInfo[];
  llms: StoreLlm[];
  mcpServers: StoreMcpServer[];
};

type LogFn = (level: 'info' | 'warn' | 'error' | 'debug', message: string) => void;

const noopLog: LogFn = () => {};

export class RuntimeManager {
  private initializeToken = 0;
  private configuredRuntimeUrl: string | null = null;

  private readonly log: LogFn;
  private readonly runtimeCli: RuntimeCliAdapter;

  constructor(
    runtimeCli: RuntimeCliAdapter,
    log: LogFn = noopLog,
  ) {
    this.runtimeCli = runtimeCli;
    this.log = log;
  }

  /** Increments and returns a token to detect stale initialization */
  nextInitToken(): number {
    return ++this.initializeToken;
  }

  /** Returns true if the given token is still the latest */
  isCurrentToken(token: number): boolean {
    return token === this.initializeToken;
  }

  async ensureRuntimeReady(composerPreferences: ComposerPreferences): Promise<RuntimeInitResult> {
    this.log('info', 'Ensuring runtime...');
    const runtimeUrl = await this.runtimeCli.ensureReady();
    return await this.initializeRuntimeMetadata(runtimeUrl, composerPreferences);
  }

  async freshInstallRuntimeReady(composerPreferences: ComposerPreferences): Promise<RuntimeInitResult> {
    this.log('info', 'Fresh-installing runtime...');
    const runtimeUrl = await this.runtimeCli.freshInstallAndStart();
    return await this.initializeRuntimeMetadata(runtimeUrl, composerPreferences);
  }

  async initializeReadyRuntime(
    runtimeUrl: string,
    authToken: string | null,
    composerPreferences: ComposerPreferences,
  ): Promise<RuntimeInitResult> {
    return await this.initializeRuntimeMetadata(runtimeUrl, composerPreferences, authToken);
  }

  private async initializeRuntimeMetadata(
    runtimeUrl: string,
    composerPreferences: ComposerPreferences,
    authToken: string | null = this.runtimeCli.authToken(),
  ): Promise<RuntimeInitResult> {
    this.configureRuntimeAuth(runtimeUrl, authToken);
    this.log('info', `Runtime ready at ${runtimeUrl}`);

    // Fetch metadata in parallel. Gateway-dependent calls (models, llms,
    // mcp-servers, composer resolve) may fail if the gateway is unavailable.
    // Use allSettled so a gateway outage doesn't block desktop initialization.
    const [resolvedR, modelsR, llmsR, mcpServersR, cloudR, profileR] =
      await Promise.allSettled([
        resolveComposerPreferences(runtimeUrl, composerPreferences),
        fetchModels(runtimeUrl),
        fetchStoreLlms(runtimeUrl),
        fetchStoreMcpServers(runtimeUrl),
        fetchCloudAccount(runtimeUrl),
        fetchLocalProfile(runtimeUrl),
      ]);

    const pick = <T>(r: PromiseSettledResult<T>, fallback: T): T =>
      r.status === 'fulfilled' ? r.value : fallback;

    // Version-incompatible errors must NOT be silently swallowed — they
    // indicate the desktop app is out of date and the user needs the
    // UpdateRequired overlay, not a "login required" screen.
    const allResults = [resolvedR, modelsR, llmsR, mcpServersR, cloudR, profileR];
    for (const r of allResults) {
      if (r.status === 'rejected' && isVersionIncompatibleError(r.reason)) {
        throw r.reason;
      }
    }

    const failedCalls = allResults.filter((r) => r.status === 'rejected');
    if (failedCalls.length > 0) {
      this.log('warn', `${failedCalls.length} metadata call(s) failed during init (gateway may be unavailable)`);
    }

    const cloud = pick(cloudR, { configured: true, user: null });
    return {
      runtimeUrl,
      profile: pick(profileR, null),
      user: cloud.user,
      cloudConfigured: cloud.configured,
      userFetchFailed: cloudR.status === 'rejected',
      resolved: pick(resolvedR, null),
      models: pick(modelsR, []),
      llms: pick(llmsR, []),
      mcpServers: pick(mcpServersR, []),
    };
  }

  getRuntimeUrl(initResult: RuntimeInitResult): string {
    return initResult.runtimeUrl;
  }

  async restart(): Promise<string> {
    const runtimeUrl = await this.runtimeCli.restart();
    this.configureRuntimeAuth(runtimeUrl, this.runtimeCli.authToken());
    return runtimeUrl;
  }

  async ensureReady(): Promise<string> {
    const runtimeUrl = await this.runtimeCli.ensureReady();
    this.configureRuntimeAuth(runtimeUrl, this.runtimeCli.authToken());
    return runtimeUrl;
  }

  private configureRuntimeAuth(runtimeUrl: string, authToken: string | null): void {
    const normalizedRuntimeUrl = runtimeUrl.trim().replace(/\/+$/, '');
    if (this.configuredRuntimeUrl && this.configuredRuntimeUrl !== normalizedRuntimeUrl) {
      configureRuntimeAuthToken(null, this.configuredRuntimeUrl);
    }
    configureRuntimeAuthToken(authToken);
    configureRuntimeAuthToken(authToken, normalizedRuntimeUrl);
    this.configuredRuntimeUrl = normalizedRuntimeUrl;
  }

}
