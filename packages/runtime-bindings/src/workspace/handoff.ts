/**
 * Hand-off: move a Chat and its project folder from one Runtime to another.
 *
 * Each Runtime packs or unpacks gzip tarballs; the client streams them from
 * the source Runtime to the target Runtime. Archive endpoints have no request
 * deadline because a project can take minutes to pack or transfer.
 */
import { listWorkspaces, normalizeChatSummary, runtimeJson, runtimeResponse } from '../runtime-api/api.js';
import type { ChatSummary } from '../core/types.js';

export type HandoffFilesMode = 'create' | 'update';

export type HandoffProjectGit = {
  branch: string | null;
  head: string | null;
  dirty: boolean;
  /** Parentless commits of HEAD; two checkouts of one project share one. */
  root_commits: string[];
};

/** A workspace folder's hand-off identity on its source host. */
export type HandoffProjectInfo = {
  project_id: string;
  name: string;
  path: string;
  hostname: string;
  git: HandoffProjectGit | null;
};

/** Where the target keeps an incoming project; the target Runtime chooses it. */
export type HandoffPlan = {
  project_id: string;
  path: string;
  mode: HandoffFilesMode;
  /** The project returns to the folder it started from on that host. */
  origin: boolean;
  hostname: string;
  /** Commits the destination already has; the source leaves their history out. */
  known_commits: string[];
};

export type HandoffFilesExportRequest = {
  mode: HandoffFilesMode;
  include_ignored?: boolean;
  known_commits?: string[];
};

export type HandoffFilesResult = {
  workspace_root: string;
  mode: HandoffFilesMode;
  files: number;
  deleted: number;
  branch: string | null;
  head: string | null;
  /** Where replaced destination work is kept: Git refs, or a backup folder. */
  backups: string[];
  warnings: string[];
};

export type ChatHandoffImportResult = {
  chat: ChatSummary;
  warnings: string[];
};

export type ChatHandoffCompleteRequest = {
  target_space?: string | null;
  target_host?: string | null;
  target_workspace_root: string;
  target_chat_id: string;
  archive?: boolean;
  /** The revision the export reported; a Chat that changed since is kept. */
  expected_revision?: string | null;
};

/** Response header carrying the exported Chat's revision. */
export const HANDOFF_REVISION_HEADER = 'x-cairnly-handoff-revision';

/** An archive body: a stream (Node or web) or bytes already in memory. */
export type HandoffArchiveBody = ReadableStream<Uint8Array> | Blob | Uint8Array;

const ARCHIVE_TYPE = 'application/gzip';

function chatPath(workspaceId: string, chatId?: string): string {
  const base = `/api/workspaces/${encodeURIComponent(workspaceId)}/chats`;
  return chatId ? `${base}/${encodeURIComponent(chatId)}` : base;
}

/** The workspace project's hand-off identity on its (source) Runtime. */
export function describeHandoffProject(runtimeUrl: string, workspaceId: string): Promise<HandoffProjectInfo> {
  return runtimeJson<HandoffProjectInfo>(
    runtimeUrl,
    `/api/workspaces/${encodeURIComponent(workspaceId)}/handoff/project`,
    { method: 'POST' },
  );
}

/** Where the (target) Runtime would put the project, and how. */
export function planHandoffDestination(
  runtimeUrl: string,
  project: Pick<HandoffProjectInfo, 'project_id' | 'name' | 'git'>,
): Promise<HandoffPlan> {
  return runtimeJson<HandoffPlan>(runtimeUrl, '/api/handoff/plan', {
    method: 'POST',
    body: {
      project_id: project.project_id,
      name: project.name,
      root_commits: project.git ? project.git.root_commits : null,
    },
  });
}

/** IDs of the Runtime's workspaces registered at `workspaceRoot` (a resolved path). */
export async function findWorkspacesAt(runtimeUrl: string, workspaceRoot: string): Promise<string[]> {
  return (await listWorkspaces(runtimeUrl))
    .filter((workspace) => workspace.workspace_root === workspaceRoot)
    .map((workspace) => workspace.workspace_id);
}

/** Pack the workspace's project folder; the response body is the archive. */
export function exportHandoffFiles(
  runtimeUrl: string,
  workspaceId: string,
  request: HandoffFilesExportRequest,
  signal?: AbortSignal,
): Promise<Response> {
  return runtimeResponse(runtimeUrl, `/api/workspaces/${encodeURIComponent(workspaceId)}/handoff/files`, {
    method: 'POST',
    json: request,
    timeout: false,
    retry: 0,
    signal,
  });
}

/** Unpack a project archive where the Runtime planned to keep it. */
export async function importHandoffFiles(
  runtimeUrl: string,
  options: { mode: HandoffFilesMode },
  body: HandoffArchiveBody,
  signal?: AbortSignal,
): Promise<HandoffFilesResult> {
  const query = new URLSearchParams({ mode: options.mode });
  const response = await runtimeResponse(runtimeUrl, `/api/handoff/files?${query}`, {
    method: 'POST',
    body: body as BodyInit,
    headers: { 'content-type': ARCHIVE_TYPE },
    timeout: false,
    retry: 0,
    signal,
  });
  return await response.json() as HandoffFilesResult;
}

/** Pack a Chat; the response body is the archive. Refused while it is busy. */
export function exportChatHandoff(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
  signal?: AbortSignal,
): Promise<Response> {
  return runtimeResponse(runtimeUrl, `${chatPath(workspaceId, chatId)}/handoff`, {
    timeout: false,
    retry: 0,
    signal,
  });
}

/** Publish a packed Chat in `workspaceId`; the Chat keeps its ID when it is free. */
export async function importChatHandoff(
  runtimeUrl: string,
  workspaceId: string,
  body: HandoffArchiveBody,
  options: { sourceSpace?: string | null } = {},
  signal?: AbortSignal,
): Promise<ChatHandoffImportResult> {
  const query = options.sourceSpace ? `?${new URLSearchParams({ source_space: options.sourceSpace })}` : '';
  const response = await runtimeResponse(runtimeUrl, `${chatPath(workspaceId)}/handoff${query}`, {
    method: 'POST',
    body: body as BodyInit,
    headers: { 'content-type': ARCHIVE_TYPE },
    timeout: false,
    retry: 0,
    signal,
  });
  const result = await response.json() as { chat: Partial<ChatSummary>; warnings?: string[] };
  return { chat: normalizeChatSummary(result.chat), warnings: result.warnings ?? [] };
}

/** Record where the Chat went on its source Runtime and, by default, archive it. */
export function completeChatHandoff(
  runtimeUrl: string,
  workspaceId: string,
  chatId: string,
  request: ChatHandoffCompleteRequest,
): Promise<{ chat_id: string; archived: boolean }> {
  return runtimeJson(runtimeUrl, `${chatPath(workspaceId, chatId)}/handoff/complete`, {
    method: 'POST',
    body: request,
  });
}
