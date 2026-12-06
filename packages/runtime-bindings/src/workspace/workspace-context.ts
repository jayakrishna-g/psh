/**
 * Immutable workspace context assigned by the runtime.
 *
 * After a client calls `POST /api/workspaces`, it receives a `workspace_id`
 * and stores it here.  All subsequent API calls use `workspaceId` to scope
 * their operations.
 *
 * This replaces the ad-hoc `ChatScope` / `clientContext` / `cwd` fields that
 * used to be duplicated on every chat create/list call.
 */

import type { ClientContext, ChatScope } from '../core/types.js';
import type { WorkspaceDetailResponse } from '../runtime-api/api.js';

export type WorkspaceContextOptions = {
  /** Runtime-assigned workspace ID. */
  workspaceId: string;

  /** Absolute resolved workspace root on the filesystem. */
  workspaceRoot: string;

  /** Optional human label (desktop) or SSH identifier. */
  workspaceKey?: string | null;

  /** Default cwd within the workspace. */
  cwd: string;

  /** Client context snapshot at registration time. */
  clientContext?: ClientContext | null;

  /** Path to .cairnly/mcp.json */
  mcpConfigPath?: string | null;

  /** The base runtime URL this workspace is bound to. */
  runtimeUrl: string;
};

export class WorkspaceContext {
  readonly workspaceId: string;
  readonly workspaceRoot: string;
  readonly workspaceKey: string | null;
  readonly cwd: string;
  readonly clientContext: ClientContext | null;
  readonly mcpConfigPath: string | null;
  readonly runtimeUrl: string;

  constructor(options: WorkspaceContextOptions) {
    this.workspaceId = options.workspaceId;
    this.workspaceRoot = options.workspaceRoot;
    this.workspaceKey = options.workspaceKey ?? null;
    this.cwd = options.cwd;
    this.clientContext = options.clientContext ?? null;
    this.mcpConfigPath = options.mcpConfigPath ?? null;
    this.runtimeUrl = options.runtimeUrl;
  }

  /** Create from a runtime registration response. */
  static fromRegistration(
    runtimeUrl: string,
    response: WorkspaceDetailResponse,
    clientContext?: ClientContext | null,
  ): WorkspaceContext {
    return new WorkspaceContext({
      workspaceId: response.workspace_id,
      workspaceRoot: response.workspace_root,
      workspaceKey: response.workspace_key ?? null,
      cwd: response.cwd ?? response.workspace_root,
      clientContext: clientContext ?? null,
      mcpConfigPath: response.mcp_config_path ?? null,
      runtimeUrl,
    });
  }

  /** Build a ChatScope from this workspace context. */
  toChatScope(): ChatScope {
    return {
      kind: 'workspace',
      workspace_root: this.workspaceRoot,
      workspace_key: this.workspaceKey,
      workspace_source: 'local',
    };
  }

  /** URL for chat-scoped routes under this workspace. */
  chatsUrl(): string {
    return `${this.runtimeUrl}/api/workspaces/${this.workspaceId}/chats`;
  }

  /** Check equality by workspace ID (runtime-assigned). */
  equals(other: WorkspaceContext | null | undefined): boolean {
    return other != null && this.workspaceId === other.workspaceId;
  }

  /** Return a new context with a different cwd. */
  withCwd(cwd: string): WorkspaceContext {
    return new WorkspaceContext({
      workspaceId: this.workspaceId,
      workspaceRoot: this.workspaceRoot,
      workspaceKey: this.workspaceKey,
      cwd,
      clientContext: this.clientContext,
      mcpConfigPath: this.mcpConfigPath,
      runtimeUrl: this.runtimeUrl,
    });
  }
}
