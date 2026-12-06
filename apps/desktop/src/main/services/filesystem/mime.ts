import path from 'node:path';

import type { WorkspaceFileMediaKind } from '../../../shared/fs-types.js';

type MediaEntry = { kind: WorkspaceFileMediaKind; mime: string };

/**
 * Extension → { viewer kind, MIME }. Drives both `previewFile` classification
 * (which viewer the renderer mounts) and the `cairnly-file://` `Content-Type`.
 * Single source of truth for local + SSH providers.
 */
const MEDIA_BY_EXT: Readonly<Record<string, MediaEntry>> = {
  '.png': { kind: 'image', mime: 'image/png' },
  '.jpg': { kind: 'image', mime: 'image/jpeg' },
  '.jpeg': { kind: 'image', mime: 'image/jpeg' },
  '.gif': { kind: 'image', mime: 'image/gif' },
  '.webp': { kind: 'image', mime: 'image/webp' },
  '.svg': { kind: 'image', mime: 'image/svg+xml' },
  '.bmp': { kind: 'image', mime: 'image/bmp' },
  '.ico': { kind: 'image', mime: 'image/x-icon' },
  '.avif': { kind: 'image', mime: 'image/avif' },
  '.pdf': { kind: 'pdf', mime: 'application/pdf' },
  '.mp4': { kind: 'video', mime: 'video/mp4' },
  '.m4v': { kind: 'video', mime: 'video/mp4' },
  '.webm': { kind: 'video', mime: 'video/webm' },
  '.ogv': { kind: 'video', mime: 'video/ogg' },
  '.mov': { kind: 'video', mime: 'video/quicktime' },
  '.mp3': { kind: 'audio', mime: 'audio/mpeg' },
  '.wav': { kind: 'audio', mime: 'audio/wav' },
  '.m4a': { kind: 'audio', mime: 'audio/mp4' },
  '.flac': { kind: 'audio', mime: 'audio/flac' },
  '.aac': { kind: 'audio', mime: 'audio/aac' },
  '.oga': { kind: 'audio', mime: 'audio/ogg' },
  '.ogg': { kind: 'audio', mime: 'audio/ogg' },
  '.opus': { kind: 'audio', mime: 'audio/ogg' },
  '.md': { kind: 'markdown', mime: 'text/markdown' },
  '.markdown': { kind: 'markdown', mime: 'text/markdown' },
  '.html': { kind: 'html', mime: 'text/html' },
  '.htm': { kind: 'html', mime: 'text/html' },
  // Phase 2 (pptxviewjs) — classified now so the renderer can show a stub.
  '.pptx': { kind: 'pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  '.ppt': { kind: 'pptx', mime: 'application/vnd.ms-powerpoint' },
  '.csv': { kind: 'spreadsheet', mime: 'text/csv' },
  '.tsv': { kind: 'spreadsheet', mime: 'text/tab-separated-values' },
  '.xlsx': { kind: 'spreadsheet', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  '.xls': { kind: 'spreadsheet', mime: 'application/vnd.ms-excel' },
  '.xlsm': { kind: 'spreadsheet', mime: 'application/vnd.ms-excel.sheet.macroEnabled.12' },
  '.xlsb': { kind: 'spreadsheet', mime: 'application/vnd.ms-excel.sheet.binary.macroEnabled.12' },
  '.ods': { kind: 'spreadsheet', mime: 'application/vnd.oasis.opendocument.spreadsheet' },
};

/** MIME for text files served over the protocol (download / open externally). */
const TEXT_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.xml': 'application/xml',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.toml': 'text/plain',
};

function extOf(filePath: string): string {
  return path.extname(filePath).toLowerCase();
}

/** Media kind + MIME for a path, or undefined if it isn't a known media type. */
export function classifyByExtension(filePath: string): MediaEntry | undefined {
  return MEDIA_BY_EXT[extOf(filePath)];
}

/** Content-Type for serving a path's bytes; falls back to octet-stream. */
export function mimeForPath(filePath: string): string {
  const ext = extOf(filePath);
  return MEDIA_BY_EXT[ext]?.mime ?? TEXT_MIME_BY_EXT[ext] ?? 'application/octet-stream';
}
