/** Browser-safe contracts for staging and referring to Scratchpad content. */

import {
  SCRATCH_REF_ID_PATTERN_SOURCE,
  SCRATCH_TOKEN_IN_TEXT_PATTERN_SOURCE,
  SCRATCH_TOKEN_PATTERN_SOURCE,
  SCRATCH_TYPES,
} from './generated-contract.js';

export { SCRATCH_TYPES } from './generated-contract.js';

export type ScratchType = (typeof SCRATCH_TYPES)[number];

export type ScratchToken = `scratch:${ScratchType}:${string}`;

export type LocalScratchTarget = {
  kind: 'local_content';
  contentId: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
};

export type ExternalScratchTarget = {
  kind: 'external';
  resourceType: string;
  resourceId: string;
  canonicalUrl?: string | null;
};

export type LocalPathScratchTarget = {
  kind: 'local_path';
  canonicalPath: string;
};

export type ScratchTarget =
  | LocalScratchTarget
  | LocalPathScratchTarget
  | ExternalScratchTarget;

export type MessageAnnotationTarget = {
  kind: 'message';
  chatId: string;
  messageId: string;
  role: 'user' | 'assistant' | 'plan';
  selectionStart?: number | null;
  selectionEnd?: number | null;
};

export type FileAnnotationTarget = {
  kind: 'file';
  path: string;
  revision: string;
  startLine?: number | null;
  endLine?: number | null;
};

/**
 * One of the user's artifact files, or a line range in it. Artifacts live in
 * the runtime's data dir, outside every workspace, so they are named by id and
 * the runtime resolves the file.
 */
export type ArtifactAnnotationTarget = {
  kind: 'artifact';
  artifactId: string;
  revision: string;
  startLine?: number | null;
  endLine?: number | null;
};

export type DiffAnnotationTarget = {
  kind: 'diff';
  path: string;
  comparisonRef: string;
  side: 'additions' | 'deletions';
  startLine: number;
  endLine: number;
  patchSha256: string;
};

export type AnnotationTarget =
  | MessageAnnotationTarget
  | FileAnnotationTarget
  | DiffAnnotationTarget
  | ArtifactAnnotationTarget;

export type AnnotationDescriptor = {
  comment: string;
  target: AnnotationTarget;
  quoteSha256: string;
  quotePreview: string;
};

/** Public/client model. Wire DTOs are normalized at the transport boundary. */
export type ScratchRefPart = {
  type: 'scratch_ref';
  scratchType: ScratchType;
  refId: string;
  token: ScratchToken;
  providerId: string;
  displayName: string;
  target: ScratchTarget;
  annotation?: AnnotationDescriptor | null;
};

export type ScratchRefSelection = Pick<ScratchRefPart, 'scratchType' | 'refId'>;

export type ScratchItemState = 'open' | 'claimed' | 'abandoned';

export type ScratchDraftItem = ScratchRefPart & {
  uploadId?: string | null;
  state: ScratchItemState;
  createdAt: string;
  updatedAt: string;
  claimedChatId?: string | null;
};

export type ScratchDraftManifest = {
  version: 1;
  draftId: string;
  workspaceId: string;
  items: Record<string, ScratchDraftItem>;
  createdAt: string;
  updatedAt: string;
};

export type ScratchpadProviderAvailability = {
  providerId: string;
  label: string;
  available: boolean;
  supportedTypes: ScratchType[];
  reason?: string | null;
};

export type ScratchpadProvidersResponse = {
  providers: ScratchpadProviderAvailability[];
};

export type ScratchpadSelection =
  | {
      kind: 'local';
      scratchType: 'file' | 'paste';
      content: Blob;
      displayName: string;
      mediaType: string;
    }
  | {
      kind: 'local_path';
      scratchType: 'folder';
      path: string;
      displayName: string;
    }
  | {
      kind: 'conversation';
      scratchType: 'conversation';
      sourceChatId: string;
      displayName: string;
    }
  | {
      kind: 'annotation';
      scratchType: 'annotation';
      comment: string;
      target: AnnotationTarget;
      quotedText: string;
    };

export type ScratchpadProviderDescriptor = {
  id: string;
  label: string;
  supportedTypes: ScratchType[];
  supportsMultiple: boolean;
};

/**
 * Client-owned provider adapter. `openPicker` may render browser UI, but the
 * shared contract deliberately has no React or Electron dependency.
 */
export type ScratchpadProviderAdapter<Context = unknown> = {
  descriptor: ScratchpadProviderDescriptor;
  availability(context: Context): Promise<ScratchpadProviderAvailability>;
  openPicker(context: Context): Promise<ScratchpadSelection[]>;
};

export type ScratchpadConversationCandidate = {
  chatId: string;
  title: string;
  workspaceId: string;
  workspaceLabel: string;
  createdAt?: string | null;
  updatedAt?: string | null;
};

export type ScratchpadConversationSearchResponse = {
  items: ScratchpadConversationCandidate[];
};

export type ScratchUploadProgress = {
  loaded: number;
  total: number | null;
  percent: number | null;
};

const SCRATCH_REF_ID_PATTERN = new RegExp(SCRATCH_REF_ID_PATTERN_SOURCE);
const SCRATCH_DRAFT_ID_PATTERN = /^draft_[A-Za-z0-9_-]{8,96}$/;
const SCRATCH_UPLOAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{7,99}$/;
const SCRATCH_TOKEN_PATTERN = new RegExp(SCRATCH_TOKEN_PATTERN_SOURCE);

function isSafeDisplayName(value: unknown): value is string {
  return isBoundedIdentifier(value, 255);
}

export function isScratchType(value: unknown): value is ScratchType {
  return typeof value === 'string' && (SCRATCH_TYPES as readonly string[]).includes(value);
}

export function createScratchToken(scratchType: ScratchType, refId: string): ScratchToken {
  if (!isScratchRefId(refId)) {
    throw new Error('Scratch reference ids must match ref_<opaque-id>.');
  }
  return `scratch:${scratchType}:${refId}`;
}

export function isScratchRefId(value: unknown): value is string {
  return typeof value === 'string' && SCRATCH_REF_ID_PATTERN.test(value);
}

export function isScratchDraftId(value: unknown): value is string {
  return typeof value === 'string' && SCRATCH_DRAFT_ID_PATTERN.test(value);
}

export function parseScratchToken(value: string): ScratchRefSelection | null {
  const match = SCRATCH_TOKEN_PATTERN.exec(value);
  if (!match || !isScratchType(match[1])) return null;
  return { scratchType: match[1], refId: match[2] as string };
}

export type ScratchTokenSpan = ScratchRefSelection & {
  token: ScratchToken;
  start: number;
  end: number;
};

/** Locate full canonical tokens without accepting a shorter ref-id prefix. */
export function findScratchTokenSpans(value: string): ScratchTokenSpan[] {
  const pattern = new RegExp(SCRATCH_TOKEN_IN_TEXT_PATTERN_SOURCE, 'g');
  const spans: ScratchTokenSpan[] = [];
  for (const match of value.matchAll(pattern)) {
    const start = match.index;
    if (start == null || !isScratchType(match[1])) continue;
    const token = match[0] as ScratchToken;
    const end = start + token.length;
    const before = start > 0 ? value[start - 1] : undefined;
    const after = end < value.length ? value[end] : undefined;
    if ((before && /[A-Za-z0-9_-]/.test(before)) || (after && /[A-Za-z0-9_-]/.test(after))) {
      continue;
    }
    spans.push({
      scratchType: match[1],
      refId: match[2] as string,
      token,
      start,
      end,
    });
  }
  return spans;
}

export function isScratchRefPart(value: unknown): value is ScratchRefPart {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ScratchRefPart>;
  if (
    candidate.type !== 'scratch_ref'
    || !isScratchType(candidate.scratchType)
    || typeof candidate.refId !== 'string'
    || typeof candidate.token !== 'string'
    || typeof candidate.providerId !== 'string'
    || !isSafeDisplayName(candidate.displayName)
    || !isScratchTarget(candidate.target)
  ) {
    return false;
  }
  const parsed = parseScratchToken(candidate.token);
  if (parsed?.scratchType !== candidate.scratchType || parsed.refId !== candidate.refId) {
    return false;
  }
  if (candidate.scratchType === 'file' || candidate.scratchType === 'paste') {
    return candidate.providerId === 'local'
      && candidate.target.kind === 'local_content'
      && candidate.annotation == null;
  }
  if (candidate.scratchType === 'folder') {
    return candidate.providerId === 'local'
      && candidate.target.kind === 'local_path'
      && candidate.annotation == null;
  }
  if (candidate.scratchType === 'conversation') {
    return candidate.providerId === 'conversation'
      && candidate.target.kind === 'local_content'
      && candidate.target.mediaType === 'text/markdown'
      && candidate.annotation == null;
  }
  if (candidate.scratchType === 'annotation') {
    return candidate.providerId === 'annotation'
      && candidate.target.kind === 'local_content'
      && candidate.target.mediaType === 'text/markdown'
      && isAnnotationDescriptor(candidate.annotation);
  }
  return false;
}

function isBoundedText(value: unknown, maxLength: number, allowEmpty = false): value is string {
  return typeof value === 'string'
    // Pydantic string limits count Unicode code points. A server-generated
    // 500-character preview can occupy 1000 UTF-16 units when it has emoji.
    && value.length <= maxLength * 2
    && (value.length <= maxLength || Array.from(value).length <= maxLength)
    && (allowEmpty || value.length > 0)
    && !value.includes('\u0000');
}

function isBoundedIdentifier(value: unknown, maxLength: number): value is string {
  return isBoundedText(value, maxLength) && !/[\u0000-\u001f\u007f]/.test(value);
}

function isWorkspaceRelativePath(value: unknown): value is string {
  if (!isBoundedIdentifier(value, 4096)) return false;
  const normalized = value.replaceAll('\\', '/').trim();
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return false;
  return normalized.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function isPositiveLine(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/** No range, or a whole one that runs forwards. */
function isOptionalLineRange(startLine: unknown, endLine: unknown): boolean {
  if (startLine == null && endLine == null) return true;
  return isPositiveLine(startLine) && isPositiveLine(endLine) && endLine >= startLine;
}

export function isAnnotationTarget(value: unknown): value is AnnotationTarget {
  const target = value && typeof value === 'object'
    ? value as Partial<AnnotationTarget>
    : null;
  if (!target) return false;
  if (target.kind === 'message') {
    const message = target as Partial<MessageAnnotationTarget>;
    const hasSelection = message.selectionStart != null || message.selectionEnd != null;
    return isBoundedIdentifier(message.chatId, 128)
      && isBoundedIdentifier(message.messageId, 256)
      && (message.role === 'user' || message.role === 'assistant' || message.role === 'plan')
      && (!hasSelection || (
        typeof message.selectionStart === 'number'
        && Number.isInteger(message.selectionStart)
        && message.selectionStart >= 0
        && typeof message.selectionEnd === 'number'
        && Number.isInteger(message.selectionEnd)
        && message.selectionEnd > message.selectionStart
      ));
  }
  if (target.kind === 'file') {
    const file = target as Partial<FileAnnotationTarget>;
    return isWorkspaceRelativePath(file.path)
      && isBoundedIdentifier(file.revision, 256)
      && isOptionalLineRange(file.startLine, file.endLine);
  }
  if (target.kind === 'artifact') {
    const artifact = target as Partial<ArtifactAnnotationTarget>;
    return typeof artifact.artifactId === 'string'
      && /^art_[0-9a-f]{10}$/.test(artifact.artifactId)
      && isBoundedIdentifier(artifact.revision, 256)
      && isOptionalLineRange(artifact.startLine, artifact.endLine);
  }
  if (target.kind === 'diff') {
    const diff = target as Partial<DiffAnnotationTarget>;
    return isWorkspaceRelativePath(diff.path)
      && isBoundedIdentifier(diff.comparisonRef, 256)
      && (diff.side === 'additions' || diff.side === 'deletions')
      && isPositiveLine(diff.startLine)
      && isPositiveLine(diff.endLine)
      && diff.endLine >= diff.startLine
      && typeof diff.patchSha256 === 'string'
      && /^[a-f0-9]{64}$/.test(diff.patchSha256);
  }
  return false;
}

export function isAnnotationDescriptor(value: unknown): value is AnnotationDescriptor {
  const descriptor = value && typeof value === 'object'
    ? value as Partial<AnnotationDescriptor>
    : null;
  return Boolean(
    descriptor
    && isBoundedText(descriptor.comment, 8000)
    && isAnnotationTarget(descriptor.target)
    && typeof descriptor.quoteSha256 === 'string'
    && /^[a-f0-9]{64}$/.test(descriptor.quoteSha256)
    && isBoundedText(descriptor.quotePreview, 500, true),
  );
}

export function isScratchTarget(value: unknown): value is ScratchTarget {
  if (!value || typeof value !== 'object') return false;
  const target = value as Partial<ScratchTarget>;
  if (target.kind === 'local_content') {
    const local = target as Partial<LocalScratchTarget>;
    return typeof local.contentId === 'string'
      && typeof local.mediaType === 'string'
      && typeof local.sizeBytes === 'number'
      && Number.isFinite(local.sizeBytes)
      && local.sizeBytes >= 0
      && typeof local.sha256 === 'string'
      && /^[a-fA-F0-9]{64}$/.test(local.sha256);
  }
  if (target.kind === 'external') {
    const external = target as Partial<ExternalScratchTarget>;
    return typeof external.resourceType === 'string'
      && external.resourceType.length > 0
      && typeof external.resourceId === 'string'
      && external.resourceId.length > 0
      && (external.canonicalUrl == null || typeof external.canonicalUrl === 'string');
  }
  if (target.kind === 'local_path') {
    const localPath = target as Partial<LocalPathScratchTarget>;
    return typeof localPath.canonicalPath === 'string'
      && localPath.canonicalPath.length > 0
      && localPath.canonicalPath.length <= 4096
      && !/[\u0000-\u001f\u007f]/.test(localPath.canonicalPath);
  }
  return false;
}

export function isScratchDraftItem(value: unknown): value is ScratchDraftItem {
  if (!isScratchRefPart(value)) return false;
  const item = value as Partial<ScratchDraftItem>;
  const validUploadId = typeof item.uploadId === 'string'
    && SCRATCH_UPLOAD_ID_PATTERN.test(item.uploadId);
  const uploadMatchesType = item.scratchType === 'file' || item.scratchType === 'paste'
    ? validUploadId
    : item.uploadId == null;
  return (item.state === 'open' || item.state === 'claimed' || item.state === 'abandoned')
    && uploadMatchesType
    && typeof item.createdAt === 'string'
    && typeof item.updatedAt === 'string'
    && (item.claimedChatId == null || typeof item.claimedChatId === 'string');
}

export function isScratchDraftManifest(value: unknown): value is ScratchDraftManifest {
  if (!value || typeof value !== 'object') return false;
  const manifest = value as Partial<ScratchDraftManifest>;
  if (
    manifest.version !== 1
    || !isScratchDraftId(manifest.draftId)
    || typeof manifest.workspaceId !== 'string'
    || typeof manifest.createdAt !== 'string'
    || typeof manifest.updatedAt !== 'string'
    || !manifest.items
    || typeof manifest.items !== 'object'
    || Array.isArray(manifest.items)
  ) {
    return false;
  }
  return Object.entries(manifest.items).every(
    ([refId, item]) => refId === item.refId && isScratchDraftItem(item),
  );
}

export function isScratchpadProviderAvailability(
  value: unknown,
): value is ScratchpadProviderAvailability {
  if (!value || typeof value !== 'object') return false;
  const provider = value as Partial<ScratchpadProviderAvailability>;
  return typeof provider.providerId === 'string'
    && provider.providerId.length > 0
    && provider.providerId.length <= 64
    && typeof provider.label === 'string'
    && provider.label.length > 0
    && provider.label.length <= 255
    && typeof provider.available === 'boolean'
    && Array.isArray(provider.supportedTypes)
    && provider.supportedTypes.every(isScratchType)
    && (provider.reason == null || typeof provider.reason === 'string');
}

export function scratchRefSelection(ref: ScratchRefPart): ScratchRefSelection {
  return { scratchType: ref.scratchType, refId: ref.refId };
}

// ---------------------------------------------------------------------------
// Runtime wire normalization (snake_case JSON -> public camelCase models)
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function scratchTargetFromWire(value: unknown): ScratchTarget | null {
  const target = asRecord(value);
  if (!target) return null;
  const normalized = target.kind === 'local_content'
    ? {
        kind: 'local_content' as const,
        contentId: target.content_id,
        mediaType: target.media_type,
        sizeBytes: target.size_bytes,
        sha256: target.sha256,
      }
    : target.kind === 'external'
      ? {
          kind: 'external' as const,
          resourceType: target.resource_type,
          resourceId: target.resource_id,
          canonicalUrl: target.canonical_url,
        }
      : target.kind === 'local_path'
        ? {
            kind: 'local_path' as const,
            canonicalPath: target.canonical_path,
          }
      : null;
  return isScratchTarget(normalized) ? normalized : null;
}

export function scratchRefPartFromWire(value: unknown): ScratchRefPart | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const target = scratchTargetFromWire(raw.target);
  const annotation = annotationDescriptorFromWire(raw.annotation);
  if (raw.annotation != null && annotation == null) return null;
  const normalized = {
    type: raw.type,
    scratchType: raw.scratch_type,
    refId: raw.ref_id,
    token: raw.token,
    providerId: raw.provider_id,
    displayName: raw.display_name,
    target,
    ...(annotation ? { annotation } : {}),
  };
  return isScratchRefPart(normalized) ? normalized : null;
}

export function annotationTargetFromWire(value: unknown): AnnotationTarget | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const normalized = raw.kind === 'message'
    ? {
        kind: 'message' as const,
        chatId: raw.chat_id,
        messageId: raw.message_id,
        role: raw.role,
        selectionStart: raw.selection_start,
        selectionEnd: raw.selection_end,
      }
    : raw.kind === 'file'
      ? {
          kind: 'file' as const,
          path: raw.path,
          revision: raw.revision,
          startLine: raw.start_line,
          endLine: raw.end_line,
        }
      : raw.kind === 'diff'
        ? {
            kind: 'diff' as const,
            path: raw.path,
            comparisonRef: raw.comparison_ref,
            side: raw.side,
            startLine: raw.start_line,
            endLine: raw.end_line,
            patchSha256: raw.patch_sha256,
          }
        : raw.kind === 'artifact'
          ? {
              kind: 'artifact' as const,
              artifactId: raw.artifact_id,
              revision: raw.revision,
              startLine: raw.start_line,
              endLine: raw.end_line,
            }
          : null;
  return isAnnotationTarget(normalized) ? normalized : null;
}

export function annotationDescriptorFromWire(value: unknown): AnnotationDescriptor | null {
  if (value == null) return null;
  const raw = asRecord(value);
  if (!raw) return null;
  const normalized = {
    comment: raw.comment,
    target: annotationTargetFromWire(raw.target),
    quoteSha256: raw.quote_sha256,
    quotePreview: raw.quote_preview,
  };
  return isAnnotationDescriptor(normalized) ? normalized : null;
}

export function scratchDraftItemFromWire(value: unknown): ScratchDraftItem | null {
  const raw = asRecord(value);
  const ref = scratchRefPartFromWire(value);
  if (!raw || !ref) return null;
  const normalized = {
    ...ref,
    uploadId: raw.upload_id,
    state: raw.state,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    claimedChatId: raw.claimed_chat_id,
  };
  return isScratchDraftItem(normalized) ? normalized : null;
}

export function scratchDraftManifestFromWire(value: unknown): ScratchDraftManifest | null {
  const raw = asRecord(value);
  const rawItems = asRecord(raw?.items);
  if (!raw || !rawItems) return null;
  const items: Record<string, ScratchDraftItem> = {};
  for (const [refId, rawItem] of Object.entries(rawItems)) {
    const item = scratchDraftItemFromWire(rawItem);
    if (!item || item.refId !== refId) return null;
    items[refId] = item;
  }
  const normalized = {
    version: raw.version,
    draftId: raw.draft_id,
    workspaceId: raw.workspace_id,
    items,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
  return isScratchDraftManifest(normalized) ? normalized : null;
}

export function scratchpadProviderAvailabilityFromWire(
  value: unknown,
): ScratchpadProviderAvailability | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const normalized = {
    providerId: raw.provider_id,
    label: raw.label,
    available: raw.available,
    supportedTypes: raw.supported_types,
    reason: raw.reason,
  };
  return isScratchpadProviderAvailability(normalized) ? normalized : null;
}

export function scratchpadConversationCandidateFromWire(
  value: unknown,
): ScratchpadConversationCandidate | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const normalized = {
    chatId: raw.chat_id,
    title: raw.title,
    workspaceId: raw.workspace_id,
    workspaceLabel: raw.workspace_label,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
  if (
    typeof normalized.chatId !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(normalized.chatId)
    || !isBoundedIdentifier(normalized.title, 180)
    || typeof normalized.workspaceId !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(normalized.workspaceId)
    || !isBoundedIdentifier(normalized.workspaceLabel, 120)
    || (normalized.createdAt != null && typeof normalized.createdAt !== 'string')
    || (normalized.updatedAt != null && typeof normalized.updatedAt !== 'string')
  ) {
    return null;
  }
  return normalized as ScratchpadConversationCandidate;
}
