import path from 'node:path';

import type { WorkspaceFilePreviewResult } from '../../../shared/fs-types.js';

export const DEFAULT_PREVIEW_MAX_BYTES = 256 * 1024;

const TEXT_EXTENSIONS = new Set([
  '.c',
  '.cc',
  '.cpp',
  '.css',
  '.csv',
  '.go',
  '.h',
  '.hpp',
  '.html',
  '.java',
  '.js',
  '.json',
  '.jsx',
  '.md',
  '.mjs',
  '.py',
  '.rs',
  '.sh',
  '.sql',
  '.toml',
  '.ts',
  '.tsx',
  '.txt',
  '.xml',
  '.yaml',
  '.yml',
]);

export function looksBinary(buffer: Buffer): boolean {
  if (buffer.length === 0) return false;
  const sampleSize = Math.min(buffer.length, 4096);
  for (let index = 0; index < sampleSize; index += 1) {
    if (buffer[index] === 0) return true;
  }
  return false;
}

export function classifyPreviewBuffer(opts: {
  path: string;
  buffer: Buffer;
  sizeBytes: number;
  maxBytes?: number;
}): WorkspaceFilePreviewResult {
  const maxBytes = opts.maxBytes ?? DEFAULT_PREVIEW_MAX_BYTES;
  if (opts.sizeBytes > maxBytes) {
    return {
      path: opts.path,
      kind: 'large',
      sizeBytes: opts.sizeBytes,
      truncated: true,
    };
  }

  if (looksBinary(opts.buffer)) {
    return {
      path: opts.path,
      kind: 'binary',
      sizeBytes: opts.sizeBytes,
    };
  }

  const extension = path.extname(opts.path).toLowerCase();
  const content = opts.buffer.toString('utf-8');
  return {
    path: opts.path,
    kind: 'text',
    content,
    sizeBytes: opts.sizeBytes,
    truncated: false,
    ...(TEXT_EXTENSIONS.has(extension) ? {} : { error: 'Previewed as text.' }),
  };
}
