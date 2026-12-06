import { runtimeClientIdentity } from '../core/client-identity.js';
import { runtimeAuthHeaders } from '../core/runtime-auth.js';
import { RuntimeError, runtimeJson, runtimeResponse } from '../runtime-api/api.js';
import type {
  AnnotationTarget,
  ScratchpadConversationCandidate,
  ScratchpadConversationSearchResponse,
  ScratchDraftItem,
  ScratchDraftManifest,
  ScratchRefPart,
  ScratchType,
  ScratchUploadProgress,
  ScratchpadProviderAvailability,
} from './contracts.js';
import {
  isAnnotationTarget,
  isScratchDraftId,
  isScratchRefId,
  scratchpadConversationCandidateFromWire,
  scratchDraftItemFromWire,
  scratchDraftManifestFromWire,
  scratchpadProviderAvailabilityFromWire,
} from './contracts.js';

export const MAX_SCRATCH_ITEM_BYTES = 50 * 1024 * 1024;
export const MAX_SCRATCH_DRAFT_ITEMS = 20;
export const MAX_SCRATCH_DRAFT_BYTES = 200 * 1024 * 1024;
export const SCRATCH_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;

type XhrFactory = () => XMLHttpRequest;

export type ScratchpadControllerOptions = {
  xhrFactory?: XhrFactory;
};

export type StageLocalOptions = {
  uploadId: string;
  scratchType: 'file' | 'paste';
  displayName: string;
  mediaType: string;
  content: Blob;
  draftId?: string | null;
  signal?: AbortSignal;
  onProgress?: (progress: ScratchUploadProgress) => void;
};

export type StageLocalPathOptions = {
  scratchType: 'folder';
  displayName: string;
  path: string;
  draftId?: string | null;
};

export type StageConversationOptions = {
  sourceChatId: string;
  draftId?: string | null;
};

export type StageAnnotationOptions = {
  comment: string;
  target: AnnotationTarget;
  quotedText: string;
  draftId?: string | null;
};

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function workspacePath(workspaceId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/scratchpad`;
}

function runtimeErrorFromXhr(xhr: XMLHttpRequest): RuntimeError {
  let code = 'http_error';
  let message = xhr.statusText || `HTTP ${xhr.status}`;
  let requestId = xhr.getResponseHeader('X-Request-ID') ?? '';
  let details: unknown;
  try {
    const value = JSON.parse(xhr.responseText) as Record<string, unknown>;
    const detail = value.detail && typeof value.detail === 'object'
      ? value.detail as Record<string, unknown>
      : null;
    const nestedDetails = value.details && typeof value.details === 'object'
      ? value.details as Record<string, unknown>
      : null;
    const envelope = detail
      ?? (nestedDetails
        && typeof nestedDetails.code === 'string'
        && typeof nestedDetails.message === 'string'
        ? nestedDetails
        : value);
    if (typeof envelope.code === 'string') code = envelope.code;
    if (typeof envelope.message === 'string') message = envelope.message;
    if (typeof value.request_id === 'string') requestId = value.request_id;
    details = value.details ?? detail ?? undefined;
  } catch {
    if (xhr.responseText) message = xhr.responseText;
  }
  return new RuntimeError(xhr.status, {
    code,
    message,
    request_id: requestId,
    details,
  });
}

function assertLocalSize(content: Blob): void {
  if (content.size > MAX_SCRATCH_ITEM_BYTES) {
    throw new Error(`Scratchpad items are limited to ${MAX_SCRATCH_ITEM_BYTES} bytes.`);
  }
}

function assertBoundedText(value: string, label: string, maxLength: number): void {
  if (!value.trim() || value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${label} must contain 1-${maxLength} safe characters.`);
  }
}

function assertConversationResultLimit(value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 50) {
    throw new Error('Conversation result limits must be between 1 and 50.');
  }
}

function assertRuntimeId(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new Error(`${label} is invalid.`);
  }
}

function annotationTargetToWire(target: AnnotationTarget): Record<string, unknown> {
  if (target.kind === 'message') {
    return {
      kind: target.kind,
      chat_id: target.chatId,
      message_id: target.messageId,
      role: target.role,
      selection_start: target.selectionStart ?? null,
      selection_end: target.selectionEnd ?? null,
    };
  }
  if (target.kind === 'file') {
    return {
      kind: target.kind,
      path: target.path,
      revision: target.revision,
      start_line: target.startLine ?? null,
      end_line: target.endLine ?? null,
    };
  }
  if (target.kind === 'artifact') {
    return {
      kind: target.kind,
      artifact_id: target.artifactId,
      revision: target.revision,
      start_line: target.startLine ?? null,
      end_line: target.endLine ?? null,
    };
  }
  return {
    kind: target.kind,
    path: target.path,
    comparison_ref: target.comparisonRef,
    side: target.side,
    start_line: target.startLine,
    end_line: target.endLine,
    patch_sha256: target.patchSha256,
  };
}

function assertScratchDraftItem(value: unknown): ScratchDraftItem {
  const item = scratchDraftItemFromWire(value);
  if (!item) {
    throw new Error('Scratchpad returned an invalid typed reference.');
  }
  return item;
}

function assertScratchDraftManifest(
  value: unknown,
  workspaceId: string,
  expectedDraftId?: string,
): ScratchDraftManifest {
  const manifest = scratchDraftManifestFromWire(value);
  if (!manifest || manifest.workspaceId !== workspaceId) {
    throw new Error('Scratchpad returned an invalid draft manifest.');
  }
  if (expectedDraftId && manifest.draftId !== expectedDraftId) {
    throw new Error('Scratchpad returned a different draft than requested.');
  }
  return manifest;
}

function normalizeConversationSearchResponse(
  response: unknown,
): ScratchpadConversationSearchResponse {
  if (!response || typeof response !== 'object') {
    throw new Error('Scratchpad returned invalid conversation results.');
  }
  const { items } = response as { items?: unknown };
  if (!Array.isArray(items) || items.length > 50) {
    throw new Error('Scratchpad returned invalid conversation results.');
  }
  const normalized = items.map(scratchpadConversationCandidateFromWire);
  if (normalized.some((candidate) => candidate == null)) {
    throw new Error('Scratchpad returned invalid conversation results.');
  }
  return { items: normalized as ScratchpadConversationCandidate[] };
}

/** Browser-safe stateful facade over the runtime Scratchpad API. */
export class ScratchpadController {
  private readonly runtimeUrl: string;
  private readonly workspaceId: string;
  private readonly xhrFactory: XhrFactory;
  private draft: ScratchDraftManifest | null = null;
  private draftPromise: Promise<ScratchDraftManifest> | null = null;

  constructor(
    runtimeUrl: string,
    workspaceId: string,
    options: ScratchpadControllerOptions = {},
  ) {
    this.runtimeUrl = trimTrailingSlash(runtimeUrl);
    this.workspaceId = workspaceId;
    this.xhrFactory = options.xhrFactory ?? (() => new XMLHttpRequest());
  }

  get draftId(): string | null {
    return this.draft?.draftId ?? null;
  }

  get manifest(): ScratchDraftManifest | null {
    return this.draft;
  }

  reset(): void {
    this.draft = null;
    this.draftPromise = null;
  }

  async ensureDraft(preferredDraftId?: string | null): Promise<ScratchDraftManifest> {
    if (preferredDraftId && !isScratchDraftId(preferredDraftId)) {
      throw new Error('Scratchpad draft ids must match draft_<opaque-id>.');
    }
    if (this.draft && (!preferredDraftId || preferredDraftId === this.draft.draftId)) {
      return this.draft;
    }
    if (this.draftPromise) return this.draftPromise;
    this.draftPromise = runtimeJson<unknown>(
      this.runtimeUrl,
      `${workspacePath(this.workspaceId)}/drafts`,
      {
        method: 'POST',
        body: { draft_id: preferredDraftId ?? null },
      },
    ).then((value) => {
      const draft = assertScratchDraftManifest(value, this.workspaceId, preferredDraftId ?? undefined);
      this.draft = draft;
      return draft;
    }).finally(() => {
      this.draftPromise = null;
    });
    return this.draftPromise;
  }

  async hydrateDraft(draftId: string): Promise<ScratchDraftManifest> {
    if (!isScratchDraftId(draftId)) {
      throw new Error('Scratchpad draft ids must match draft_<opaque-id>.');
    }
    const value = await runtimeJson<unknown>(
      this.runtimeUrl,
      `${workspacePath(this.workspaceId)}/drafts/${encodeURIComponent(draftId)}`,
    );
    const draft = assertScratchDraftManifest(value, this.workspaceId, draftId);
    this.draft = draft;
    return draft;
  }

  async listProviders(): Promise<ScratchpadProviderAvailability[]> {
    const response = await runtimeJson<unknown>(
      this.runtimeUrl,
      `${workspacePath(this.workspaceId)}/providers`,
    );
    if (!response || typeof response !== 'object') {
      throw new Error('Scratchpad returned an invalid provider list.');
    }
    const providers = (response as { providers?: unknown }).providers;
    if (!Array.isArray(providers)) {
      throw new Error('Scratchpad returned an invalid provider list.');
    }
    const normalized = providers.map(scratchpadProviderAvailabilityFromWire);
    if (normalized.some((provider) => provider == null)) {
      throw new Error('Scratchpad returned an invalid provider list.');
    }
    return normalized as ScratchpadProviderAvailability[];
  }

  async stageLocal(options: StageLocalOptions): Promise<ScratchDraftItem> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,99}$/.test(options.uploadId)) {
      throw new Error('Scratchpad upload ids must be stable URL-safe identifiers.');
    }
    assertLocalSize(options.content);
    assertBoundedText(options.displayName, 'Scratchpad display names', 255);
    assertBoundedText(options.mediaType || 'application/octet-stream', 'Media types', 255);
    const draft = await this.ensureDraft(options.draftId);
    const query = new URLSearchParams({
      upload_id: options.uploadId,
      scratch_type: options.scratchType,
      display_name: options.displayName,
      media_type: options.mediaType || 'application/octet-stream',
    });
    const path = `${workspacePath(this.workspaceId)}/drafts/${encodeURIComponent(draft.draftId)}/items/local?${query}`;
    const item = await this.uploadBlob(path, options.content, options.signal, options.onProgress);
    this.upsertItem(item, draft.draftId);
    return item;
  }

  async stageLocalPath(options: StageLocalPathOptions): Promise<ScratchDraftItem> {
    assertBoundedText(options.displayName, 'Scratchpad display names', 255);
    assertBoundedText(options.path, 'Local folder paths', 4096);
    const draft = await this.ensureDraft(options.draftId);
    const item = assertScratchDraftItem(await runtimeJson<unknown>(
      this.runtimeUrl,
      `${workspacePath(this.workspaceId)}/drafts/${encodeURIComponent(draft.draftId)}/items/local-path`,
      {
        method: 'POST',
        body: {
          scratch_type: options.scratchType,
          display_name: options.displayName,
          path: options.path,
        },
      },
    ));
    this.upsertItem(item, draft.draftId);
    return item;
  }

  async stageConversation(options: StageConversationOptions): Promise<ScratchDraftItem> {
    assertRuntimeId(options.sourceChatId, 'Previous conversation Chat ID');
    const draft = await this.ensureDraft(options.draftId);
    const item = assertScratchDraftItem(await runtimeJson<unknown>(
      this.runtimeUrl,
      `${workspacePath(this.workspaceId)}/drafts/${encodeURIComponent(draft.draftId)}/items/conversation`,
      {
        method: 'POST',
        body: {
          source_chat_id: options.sourceChatId,
        },
      },
    ));
    this.upsertItem(item, draft.draftId);
    return item;
  }

  async stageAnnotation(options: StageAnnotationOptions): Promise<ScratchDraftItem> {
    if (!options.comment.trim() || options.comment.length > 8_000 || options.comment.includes('\0')) {
      throw new Error('Annotation comments must contain 1-8000 characters.');
    }
    if (options.quotedText.length > 262_144 || options.quotedText.includes('\0')) {
      throw new Error('Annotation target snapshots are limited to 262144 characters.');
    }
    if (!isAnnotationTarget(options.target)) {
      throw new Error('Annotation targets must use a valid message, workspace file, or Git diff locator.');
    }
    const draft = await this.ensureDraft(options.draftId);
    const item = assertScratchDraftItem(await runtimeJson<unknown>(
      this.runtimeUrl,
      `${workspacePath(this.workspaceId)}/drafts/${encodeURIComponent(draft.draftId)}/items/annotation`,
      {
        method: 'POST',
        body: {
          comment: options.comment,
          target: annotationTargetToWire(options.target),
          quoted_text: options.quotedText,
        },
      },
    ));
    this.upsertItem(item, draft.draftId);
    return item;
  }

  async abandon(draftId: string, refId: string): Promise<ScratchDraftItem> {
    if (!isScratchDraftId(draftId) || !isScratchRefId(refId)) {
      throw new Error('Scratchpad abandon requires valid draft and reference IDs.');
    }
    const item = assertScratchDraftItem(await runtimeJson<unknown>(
      this.runtimeUrl,
      `${workspacePath(this.workspaceId)}/drafts/${encodeURIComponent(draftId)}/items/${encodeURIComponent(refId)}/abandon`,
      { method: 'POST' },
    ));
    this.upsertItem(item, draftId);
    return item;
  }

  async restore(draftId: string, refId: string): Promise<ScratchDraftItem> {
    if (!isScratchDraftId(draftId) || !isScratchRefId(refId)) {
      throw new Error('Scratchpad restore requires valid draft and reference IDs.');
    }
    const item = assertScratchDraftItem(await runtimeJson<unknown>(
      this.runtimeUrl,
      `${workspacePath(this.workspaceId)}/drafts/${encodeURIComponent(draftId)}/items/${encodeURIComponent(refId)}/restore`,
      { method: 'POST' },
    ));
    this.upsertItem(item, draftId);
    return item;
  }

  async loadDraftImage(
    draftId: string,
    refId: string,
    signal?: AbortSignal,
  ): Promise<Blob> {
    if (!isScratchDraftId(draftId) || !isScratchRefId(refId)) {
      throw new Error('Scratchpad image preview requires valid draft and reference IDs.');
    }
    return this.fetchImage(
      `${workspacePath(this.workspaceId)}/drafts/${encodeURIComponent(draftId)}/items/${encodeURIComponent(refId)}/image`,
      signal,
    );
  }

  draftContentUrl(draftId: string, refId: string): string {
    if (!isScratchDraftId(draftId) || !isScratchRefId(refId)) {
      throw new Error('Scratchpad content requires valid draft and reference IDs.');
    }
    return `${this.runtimeUrl}${workspacePath(this.workspaceId)}/drafts/${encodeURIComponent(draftId)}/items/${encodeURIComponent(refId)}/content`;
  }

  chatContentUrl(chatId: string, refId: string): string {
    assertRuntimeId(chatId, 'Scratchpad Chat ID');
    if (!isScratchRefId(refId)) {
      throw new Error('Scratchpad content requires a valid reference ID.');
    }
    return `${this.runtimeUrl}${workspacePath(this.workspaceId)}/chats/${encodeURIComponent(chatId)}/items/${encodeURIComponent(refId)}/content`;
  }

  async loadDraftText(
    draftId: string,
    refId: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!isScratchDraftId(draftId) || !isScratchRefId(refId)) {
      throw new Error('Scratchpad content requires valid draft and reference IDs.');
    }
    return this.fetchText(
      `${workspacePath(this.workspaceId)}/drafts/${encodeURIComponent(draftId)}/items/${encodeURIComponent(refId)}/content`,
      maxBytes,
      signal,
      'Scratchpad attachment',
    );
  }

  async loadChatImage(
    chatId: string,
    refId: string,
    signal?: AbortSignal,
  ): Promise<Blob> {
    assertRuntimeId(chatId, 'Scratchpad Chat ID');
    if (!isScratchRefId(refId)) {
      throw new Error('Scratchpad image preview requires a valid reference ID.');
    }
    return this.fetchImage(
      `${workspacePath(this.workspaceId)}/chats/${encodeURIComponent(chatId)}/items/${encodeURIComponent(refId)}/image`,
      signal,
    );
  }

  async loadChatText(
    chatId: string,
    refId: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<string> {
    assertRuntimeId(chatId, 'Scratchpad Chat ID');
    if (!isScratchRefId(refId)) {
      throw new Error('Scratchpad content requires a valid reference ID.');
    }
    return this.fetchText(
      `${workspacePath(this.workspaceId)}/chats/${encodeURIComponent(chatId)}/items/${encodeURIComponent(refId)}/content`,
      maxBytes,
      signal,
      'Scratchpad attachment',
    );
  }

  async listRecentConversations(
    limit = 50,
  ): Promise<ScratchpadConversationSearchResponse> {
    assertConversationResultLimit(limit);
    const params = new URLSearchParams({ limit: String(limit) });
    const response = await runtimeJson<unknown>(
      this.runtimeUrl,
      `${workspacePath(this.workspaceId)}/providers/conversation/recent?${params}`,
    );
    return normalizeConversationSearchResponse(response);
  }

  async searchConversations(
    query: string,
    limit = 50,
  ): Promise<ScratchpadConversationSearchResponse> {
    assertBoundedText(query, 'Conversation search queries', 200);
    assertConversationResultLimit(limit);
    const params = new URLSearchParams({
      q: query.trim(),
      limit: String(limit),
    });
    const response = await runtimeJson<unknown>(
      this.runtimeUrl,
      `${workspacePath(this.workspaceId)}/providers/conversation/search?${params}`,
    );
    return normalizeConversationSearchResponse(response);
  }

  private upsertItem(item: ScratchDraftItem, expectedDraftId?: string): void {
    if (!this.draft || (expectedDraftId && this.draft.draftId !== expectedDraftId)) return;
    const items = { ...this.draft.items, [item.refId]: item };
    this.draft = { ...this.draft, items };
  }

  private uploadBlob(
    path: string,
    content: Blob,
    signal?: AbortSignal,
    onProgress?: (progress: ScratchUploadProgress) => void,
  ): Promise<ScratchDraftItem> {
    return new Promise<ScratchDraftItem>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('The upload was cancelled.', 'AbortError'));
        return;
      }
      const xhr = this.xhrFactory();
      const abort = () => xhr.abort();
      signal?.addEventListener('abort', abort, { once: true });
      xhr.open('POST', `${this.runtimeUrl}${path}`);
      xhr.timeout = SCRATCH_UPLOAD_TIMEOUT_MS;
      const identity = runtimeClientIdentity();
      xhr.setRequestHeader('X-Cairnly-Client-Name', identity.name);
      xhr.setRequestHeader('X-Cairnly-Client-Version', identity.version);
      xhr.setRequestHeader('X-Cairnly-Client-Variant', identity.variant);
      for (const [key, value] of Object.entries(runtimeAuthHeaders(this.runtimeUrl))) {
        xhr.setRequestHeader(key, value);
      }
      xhr.setRequestHeader('Content-Type', content.type || 'application/octet-stream');
      xhr.upload.onprogress = (event) => {
        const total = event.lengthComputable ? event.total : null;
        onProgress?.({
          loaded: event.loaded,
          total,
          percent: total && total > 0 ? Math.round((event.loaded / total) * 100) : null,
        });
      };
      xhr.onerror = () => {
        signal?.removeEventListener('abort', abort);
        reject(new Error('Scratchpad upload failed because the runtime could not be reached.'));
      };
      xhr.ontimeout = () => {
        signal?.removeEventListener('abort', abort);
        reject(new Error('Scratchpad upload timed out.'));
      };
      xhr.onabort = () => {
        signal?.removeEventListener('abort', abort);
        reject(new DOMException('The upload was cancelled.', 'AbortError'));
      };
      xhr.onload = () => {
        signal?.removeEventListener('abort', abort);
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(runtimeErrorFromXhr(xhr));
          return;
        }
        try {
          resolve(assertScratchDraftItem(JSON.parse(xhr.responseText)));
        } catch {
          reject(new Error('Scratchpad upload returned an invalid response.'));
        }
      };
      xhr.send(content);
    });
  }

  private async fetchImage(path: string, signal?: AbortSignal): Promise<Blob> {
    const response = await this.fetchResponse(path, signal, 'Scratchpad image preview');
    if (!response.headers.get('Content-Type')?.toLowerCase().startsWith('image/')) {
      await response.body?.cancel();
      throw new Error('Scratchpad image preview returned non-image content.');
    }
    return response.blob();
  }

  private async fetchText(
    path: string,
    maxBytes: number,
    signal: AbortSignal | undefined,
    label: string,
  ): Promise<string> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024) {
      throw new Error('Scratchpad text preview size limit is invalid.');
    }
    const response = await this.fetchResponse(path, signal, label);
    const declaredSize = Number(response.headers.get('Content-Length'));
    if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
      await response.body?.cancel();
      throw new Error(`Scratchpad text preview exceeds ${maxBytes} bytes.`);
    }
    if (!response.body) return '';
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return text + decoder.decode();
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new Error(`Scratchpad text preview exceeds ${maxBytes} bytes.`);
        }
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
  }

  private async fetchResponse(
    path: string,
    signal: AbortSignal | undefined,
    _label: string,
  ): Promise<Response> {
    const response = await runtimeResponse(this.runtimeUrl, path, {
      signal,
      cache: 'no-store',
    });
    return response;
  }
}

export function scratchRefFromDraftItem(item: ScratchDraftItem): ScratchRefPart {
  const {
    uploadId: _uploadId,
    state: _state,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    claimedChatId: _claimedChatId,
    ...ref
  } = item;
  return ref;
}

export function scratchTypeLabel(scratchType: ScratchType): string {
  switch (scratchType) {
    case 'file': return 'File';
    case 'paste': return 'Paste';
    case 'folder': return 'Folder';
    case 'conversation': return 'Previous conversation';
    case 'annotation': return 'Annotation';
  }
}
