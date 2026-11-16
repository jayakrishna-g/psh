import type { CreateWorktreeWorkspaceRequest } from '../../shared/git-types.js';
import type { SpaceRuntimeOwner } from '../../shared/space-types.js';

type UnknownRecord = Record<string, unknown>;

function record(value: unknown, label: string): UnknownRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as UnknownRecord;
}

function onlyFields(value: UnknownRecord, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed);
  const unexpected = Object.keys(value).find((key) => !allowedSet.has(key));
  if (unexpected) throw new Error(`${label} contains unexpected field “${unexpected}”.`);
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value;
}

function optionalString(value: unknown, label: string): string | undefined {
  if (typeof value === 'undefined') return undefined;
  return requiredString(value, label).trim();
}

function parseOwner(value: unknown): SpaceRuntimeOwner {
  const owner = record(value, 'Runtime action owner');
  onlyFields(owner, ['accountId', 'runtimeUrl', 'generation'], 'Runtime action owner');
  if (!Number.isSafeInteger(owner.generation) || (owner.generation as number) < 0) {
    throw new Error('Runtime generation must be a non-negative integer.');
  }
  return {
    accountId: requiredString(owner.accountId, 'Runtime account'),
    runtimeUrl: requiredString(owner.runtimeUrl, 'Runtime URL'),
    generation: owner.generation as number,
  };
}

/** Adopting a worktree the Runtime already made: a folder, not a request. */
export function parseAttachWorktreeWorkspaceIpc(value: unknown): {
  sourceWorkspaceId: string;
  workspaceRoot: string;
  label: string;
  owner: SpaceRuntimeOwner;
} {
  const payload = record(value, 'Attach worktree payload');
  onlyFields(
    payload,
    ['sourceWorkspaceId', 'workspaceRoot', 'label', 'owner'],
    'Attach worktree payload',
  );
  const workspaceRoot = requiredString(payload.workspaceRoot, 'Checkout folder');
  // A NUL would truncate the path somewhere below this, so it is refused here
  // rather than wherever it would stop meaning what it says.
  if (workspaceRoot.includes('\0')) throw new Error('Checkout folder must not contain NUL.');
  return {
    owner: parseOwner(payload.owner),
    sourceWorkspaceId: requiredString(payload.sourceWorkspaceId, 'Source workspace id'),
    workspaceRoot,
    label: requiredString(payload.label, 'Project name').trim(),
  };
}

export function parseCreateWorktreeWorkspaceIpc(value: unknown): {
  sourceWorkspaceId: string;
  request: CreateWorktreeWorkspaceRequest;
  owner: SpaceRuntimeOwner;
} {
  const payload = record(value, 'Create worktree payload');
  onlyFields(payload, ['sourceWorkspaceId', 'request', 'owner'], 'Create worktree payload');
  const owner = parseOwner(payload.owner);
  const request = record(payload.request, 'Create worktree request');
  onlyFields(
    request,
    ['workspaceName', 'branchName', 'location', 'baseRef', 'allowExistingBranch', 'fetchRemote'],
    'Create worktree request',
  );
  const location = typeof request.location === 'undefined'
    ? undefined
    : requiredString(request.location, 'Worktree location').trim();
  if (
    typeof request.allowExistingBranch !== 'undefined'
    && typeof request.allowExistingBranch !== 'boolean'
  ) {
    throw new Error('Allow existing branch must be a boolean.');
  }
  const baseRef = optionalString(request.baseRef, 'Worktree base ref');
  const fetchRemote = optionalString(request.fetchRemote, 'Fetch remote');
  return {
    owner,
    sourceWorkspaceId: requiredString(payload.sourceWorkspaceId, 'Source workspace id'),
    request: {
      workspaceName: requiredString(request.workspaceName, 'Workspace name'),
      branchName: requiredString(request.branchName, 'Branch name'),
      ...(location ? { location } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(request.allowExistingBranch ? { allowExistingBranch: true } : {}),
      ...(fetchRemote ? { fetchRemote } : {}),
    },
  };
}
