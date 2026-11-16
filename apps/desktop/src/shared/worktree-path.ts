export const MAX_WORKTREE_PATH_SEGMENT_BYTES = 120;

const WINDOWS_RESERVED_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const TRUNCATED_SEGMENT_HASH_LENGTH = 12;
const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

function truncateUtf8(value: string, maxBytes: number): string {
  let bytes = 0;
  let result = '';
  for (const character of value) {
    const characterBytes = utf8ByteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

/** Stable FNV-1a suffix for keeping separately-truncated path leaves distinct. */
function compactPathHash(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of UTF8_ENCODER.encode(value)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0').slice(-TRUNCATED_SEGMENT_HASH_LENGTH);
}

function limitPathSegment(value: string): string {
  if (utf8ByteLength(value) <= MAX_WORKTREE_PATH_SEGMENT_BYTES) return value;
  const suffix = `-${compactPathHash(value)}`;
  const prefix = truncateUtf8(
    value,
    MAX_WORKTREE_PATH_SEGMENT_BYTES - utf8ByteLength(suffix),
  ).replace(/[. ]+$/g, '');
  return `${prefix}${suffix}`;
}

/** Produce a deterministic path leaf that is valid on Windows, macOS, and Linux. */
export function safeWorktreePathSegment(value: string): string {
  const normalized = value
    .normalize('NFKD')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/[. ]+$/g, '')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  const safe = normalized || 'worktree';
  return limitPathSegment(
    WINDOWS_RESERVED_DEVICE_NAME.test(safe) ? `_${safe}` : safe,
  );
}
