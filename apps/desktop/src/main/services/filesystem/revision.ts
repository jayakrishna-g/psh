import { createHash } from 'node:crypto';
import type { WorkspaceFileWriteRequest } from '../../../shared/fs-types.js';

const REVISION_PREFIX = 'sha256:';
export const MAX_WORKSPACE_FILE_WRITE_BYTES = 5 * 1024 * 1024;
export const MAX_WORKSPACE_BINARY_WRITE_BYTES = 50 * 1024 * 1024;

export function workspaceFileRevision(content: string | Buffer): string {
  return `${REVISION_PREFIX}${createHash('sha256').update(content).digest('hex')}`;
}

export function isWorkspaceFileRevision(value: string): boolean {
  return /^sha256:[0-9a-f]{64}$/.test(value);
}

export function workspaceFileWriteBuffer(request: WorkspaceFileWriteRequest): Buffer {
  if ('bytes' in request && request.bytes !== undefined) {
    if (!(request.bytes instanceof Uint8Array)) {
      throw new Error('Binary file content must be a byte array.');
    }
    return Buffer.from(request.bytes);
  }
  if (typeof request.content !== 'string') {
    throw new Error('Text file content must be a string.');
  }
  return Buffer.from(request.content, 'utf-8');
}

export function assertWorkspaceFileWriteSize(request: WorkspaceFileWriteRequest): void {
  const size = 'bytes' in request && request.bytes !== undefined
    ? request.bytes.byteLength
    : Buffer.byteLength(request.content ?? '', 'utf-8');
  const limit = 'bytes' in request && request.bytes !== undefined
    ? MAX_WORKSPACE_BINARY_WRITE_BYTES
    : MAX_WORKSPACE_FILE_WRITE_BYTES;
  if (size > limit) {
    throw new Error(`Editable files cannot exceed ${Math.round(limit / (1024 * 1024))} MB.`);
  }
}
