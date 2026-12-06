/**
 * Desktop runtime facade — high-level entry point for the Electron desktop client.
 *
 * Composes `RuntimeController`, `AuthController`, `RuntimeManager`, and
 * workspace registration behind a single factory.  The desktop client can
 * switch workspaces dynamically via `setWorkspace()`.
 *
 * SSH workspaces are handled identically — the desktop's remote bootstrap
 * sets up a tunnel and this facade simply points at the tunnelled runtime URL.
 *
 * Usage:
 * ```ts
 * const runtime = createDesktopRuntime({ bootstrap, bus });
 * await runtime.ensureReady();
 * await runtime.setWorkspace({ workspaceRoot: '/path/to/project' });
 * const chatOps = runtime.chatOps();
 * ```
 */

import {
  registerWorkspace,
} from '../runtime-api/api.js';
import {
  createLocalRuntimeCliAdapter,
  type RuntimeBootstrapOptions,
  type RuntimeCliAdapter,
} from '../node-runtime/runtime-cli.js';
import { WorkspaceContext } from '../workspace/workspace-context.js';
import type {
  ClientContext,
} from '../core/types.js';

export type DesktopRuntimeOptions = {
  /** RuntimeCliAdapter bootstrap options. */
  bootstrap?: RuntimeBootstrapOptions;

  /** Optional log function. */
  log?: (message: string) => void;
};

export type SetWorkspaceOptions = {
  /** Absolute workspace root path. */
  workspaceRoot: string;

  /** Optional workspace key (SSH identifier, etc). */
  workspaceKey?: string | null;

  /** Working directory within the workspace. */
  cwd?: string;

  /** Client context for this workspace. */
  clientContext?: ClientContext;

  /** MCP config path override. */
  mcpConfigPath?: string | null;

  /**
   * Override runtime URL — used by SSH to point at a tunnelled remote daemon.
   * If not provided, uses the local daemon URL.
   */
  runtimeUrl?: string;
};

export type DesktopRuntime = {
  /** Ensure the local daemon is running. */
  ensureReady(): Promise<string>;

  /** Register or switch to a workspace. */
  setWorkspace(options: SetWorkspaceOptions): Promise<WorkspaceContext>;

  /** The current workspace context (null before setWorkspace). */
  readonly workspace: WorkspaceContext | null;

  /** The local runtime URL (from ensureReady). */
  readonly runtimeUrl: string | null;

  /** The underlying CLI adapter. */
  readonly adapter: RuntimeCliAdapter;

  /** Tear down. */
  dispose(): Promise<void>;
};

export function createDesktopRuntime(options: DesktopRuntimeOptions = {}): DesktopRuntime {
  const adapter = createLocalRuntimeCliAdapter(options.bootstrap);
  const log = options.log ?? (() => {});

  let localRuntimeUrl: string | null = null;
  let workspace: WorkspaceContext | null = null;

  return {
    async ensureReady() {
      localRuntimeUrl = await adapter.ensureReady();
      log(`Desktop runtime ready at ${localRuntimeUrl}`);
      return localRuntimeUrl;
    },

    async setWorkspace(wsOptions) {
      const effectiveUrl = wsOptions.runtimeUrl ?? localRuntimeUrl;
      if (!effectiveUrl) {
        throw new Error('Call ensureReady() before setWorkspace(), or provide a runtimeUrl');
      }

      const clientContext = wsOptions.clientContext ?? {
        host_client: 'desktop',
        client_name: 'cairnly-desktop',
        cwd: wsOptions.cwd ?? wsOptions.workspaceRoot,
        workspace_roots: [wsOptions.workspaceRoot],
        platform: process.platform,
        shell: null,
        sandbox_request: {
          mode: 'workspace',
          roots: [wsOptions.workspaceRoot],
          approval_policy: 'client',
        },
        skills_paths: [],
      };

      const response = await registerWorkspace(effectiveUrl, {
        workspace_root: wsOptions.workspaceRoot,
        workspace_key: wsOptions.workspaceKey ?? null,
        cwd: wsOptions.cwd ?? wsOptions.workspaceRoot,
        client_context: clientContext as unknown as Record<string, unknown>,
        mcp_config_path: wsOptions.mcpConfigPath ?? null,
      });

      workspace = WorkspaceContext.fromRegistration(effectiveUrl, response, clientContext);
      log(`Workspace activated: ${workspace.workspaceId} (${workspace.workspaceRoot})`);
      return workspace;
    },

    get workspace() {
      return workspace;
    },

    get runtimeUrl() {
      return localRuntimeUrl;
    },

    get adapter() {
      return adapter;
    },

    async dispose() {
      workspace = null;
    },
  };
}
