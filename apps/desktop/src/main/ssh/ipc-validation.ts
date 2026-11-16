import { validateSshPort } from './validation.js';
import {
  parseWorkspaceEditPatch,
  type WorkspaceEditPatch,
} from '../../shared/workspace-appearance.js';
import { parseSpaceIdentity, type SpaceIdentity } from '../../shared/space-types.js';

type UnknownRecord = Record<string, unknown>;

export type AddRemoteWorkspaceRequest = {
  spacePreferences?: SpaceIdentity;
  label: string;
  host: string;
  user: string;
  port: number;
  remoteRoot: string;
  identityFile?: string;
  configAlias?: string;
};

export type SshPickerConnectRequest = {
  host: string;
  user: string;
  port: number;
  identityFile?: string;
  configAlias?: string;
};

export type SshPickerSaveRequest = {
  sessionId: string;
  label: string;
  remoteRoot: string;
};

function requestRecord(value: unknown, label: string): UnknownRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as UnknownRecord;
}

function stringProperty(
  record: UnknownRecord,
  key: string,
  options: { optional?: boolean; allowEmpty?: boolean } = {},
): string | undefined {
  const value = record[key];
  if (options.optional && (value === undefined || value === null || value === '')) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`SSH request ${key} must be a string.`);
  }
  if (!options.allowEmpty && !value.trim()) {
    throw new Error(`SSH request ${key} cannot be empty.`);
  }
  return value;
}

function connectionRequest(value: unknown, label: string): SshPickerConnectRequest {
  const request = requestRecord(value, label);
  const identityFile = stringProperty(request, 'identityFile', { optional: true });
  const configAlias = stringProperty(request, 'configAlias', { optional: true });
  return {
    host: stringProperty(request, 'host', { allowEmpty: true })!,
    user: stringProperty(request, 'user', { allowEmpty: true })!,
    port: validateSshPort(request.port),
    ...(identityFile ? { identityFile } : {}),
    ...(configAlias ? { configAlias } : {}),
  };
}

export function parseListSshHostsRequest(value: unknown): { configPath?: string } {
  if (value === undefined) return {};
  const request = requestRecord(value, 'SSH host-list request');
  const configPath = stringProperty(request, 'configPath', { optional: true });
  return configPath ? { configPath } : {};
}

export function parseSshIdRequest(value: unknown): { id: string } {
  const request = requestRecord(value, 'SSH id request');
  return { id: stringProperty(request, 'id')! };
}

export function parseRenameRemoteWorkspaceRequest(value: unknown): { id: string; label: string } {
  const request = requestRecord(value, 'Rename remote workspace request');
  return {
    id: stringProperty(request, 'id')!,
    label: stringProperty(request, 'label')!.trim(),
  };
}

export function parseUpdateRemoteWorkspaceRequest(
  value: unknown,
): { id: string; patch: WorkspaceEditPatch } {
  const request = requestRecord(value, 'Update remote workspace request');
  return {
    id: stringProperty(request, 'id')!,
    patch: parseWorkspaceEditPatch(request.patch),
  };
}

export function parseSshSessionIdRequest(value: unknown): { sessionId: string } {
  const request = requestRecord(value, 'SSH picker-dispose request');
  return { sessionId: stringProperty(request, 'sessionId')! };
}

export function parseAddRemoteWorkspaceRequest(value: unknown): AddRemoteWorkspaceRequest {
  const request = requestRecord(value, 'Add remote workspace request');
  const connection = connectionRequest(request, 'Add remote workspace request');
  return {
    ...connection,
    label: stringProperty(request, 'label', { allowEmpty: true })!,
    remoteRoot: stringProperty(request, 'remoteRoot')!,
    ...(request.spacePreferences !== undefined ? { spacePreferences: parseSpaceIdentity(request.spacePreferences) } : {}),
  };
}

export function parseSshPickerConnectRequest(value: unknown): SshPickerConnectRequest {
  return connectionRequest(value, 'SSH picker-connect request');
}

export function parseSshPickerSaveRequest(value: unknown): SshPickerSaveRequest {
  const request = requestRecord(value, 'SSH picker-save request');
  return {
    sessionId: stringProperty(request, 'sessionId')!,
    label: stringProperty(request, 'label', { allowEmpty: true })!,
    remoteRoot: stringProperty(request, 'remoteRoot')!,
  };
}
