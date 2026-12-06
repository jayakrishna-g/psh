import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ScratchpadController,
  annotationTargetFromWire,
  createScratchToken,
  findScratchTokenSpans,
  isAnnotationTarget,
  isScratchRefPart,
  parseScratchToken,
  scratchRefPartFromWire,
  scratchpadConversationCandidateFromWire,
  type ScratchDraftItem,
  type ScratchDraftManifest,
  type ScratchRefPart,
} from '../../src/scratchpad/index.js';
import { ChatStreamManager } from '../../src/streaming-core/stream-manager.js';
import { ChatSocket, type ChatEventHandler, type PromptOptions } from '../../src/streaming-core/socket.js';
import { isRuntimeError } from '../../src/runtime-api/api.js';
import { restoreStructuredMessages } from '../../src/chat/structured.js';
import type { ChatMessageRecord } from '../../src/core/types.js';
import {
  configureRuntimeClientIdentity,
  runtimeClientIdentity,
} from '../../src/core/client-identity.js';
import {
  configureRuntimeAuthToken,
  runtimeAuthHeaders,
} from '../../src/core/runtime-auth.js';

const REF: ScratchRefPart = {
  type: 'scratch_ref',
  scratchType: 'file',
  refId: 'ref_abcdefgh',
  token: 'scratch:file:ref_abcdefgh',
  providerId: 'local',
  displayName: 'report.pdf',
  target: {
    kind: 'local_content',
    contentId: 'content-1',
    mediaType: 'application/pdf',
    sizeBytes: 4,
    sha256: 'a'.repeat(64),
  },
};

const ITEM: ScratchDraftItem = {
  ...REF,
  uploadId: 'upload_fixture_item',
  state: 'open',
  createdAt: '2026-07-15T00:00:00Z',
  updatedAt: '2026-07-15T00:00:00Z',
  claimedChatId: null,
};

const FOLDER_REF: ScratchRefPart = {
  type: 'scratch_ref',
  scratchType: 'folder',
  refId: 'ref_folder1234',
  token: 'scratch:folder:ref_folder1234',
  providerId: 'local',
  displayName: 'research',
  target: {
    kind: 'local_path',
    canonicalPath: '/Users/test/research',
  },
};

const CONVERSATION_REF: ScratchRefPart = {
  type: 'scratch_ref',
  scratchType: 'conversation',
  refId: 'ref_conversation1',
  token: 'scratch:conversation:ref_conversation1',
  providerId: 'conversation',
  displayName: 'Architecture review',
  target: {
    kind: 'local_content',
    contentId: 'sha256:conversation',
    mediaType: 'text/markdown',
    sizeBytes: 42,
    sha256: 'b'.repeat(64),
  },
};

const ANNOTATION_REF: ScratchRefPart = {
  type: 'scratch_ref',
  scratchType: 'annotation',
  refId: 'ref_annotation1',
  token: 'scratch:annotation:ref_annotation1',
  providerId: 'annotation',
  displayName: 'Comment on message',
  target: {
    kind: 'local_content',
    contentId: 'sha256:annotation',
    mediaType: 'text/markdown',
    sizeBytes: 128,
    sha256: 'c'.repeat(64),
  },
  annotation: {
    comment: 'Correct this claim.',
    target: {
      kind: 'message',
      chatId: 'chat_12345678',
      messageId: 'message_12345678',
      role: 'assistant',
      selectionStart: 2,
      selectionEnd: 12,
    },
    quoteSha256: 'd'.repeat(64),
    quotePreview: 'selected text',
  },
};

test('annotation previews use the runtime Unicode character limit, not UTF-16 length', () => {
  const reference = {
    ...ANNOTATION_REF,
    annotation: { ...ANNOTATION_REF.annotation!, quotePreview: '😀'.repeat(500) },
  };
  assert.equal(isScratchRefPart(reference), true);
  assert.equal(isScratchRefPart({
    ...reference,
    annotation: { ...reference.annotation, quotePreview: '😀'.repeat(501) },
  }), false);
});

test('conversation candidates accept bounded Unicode titles and workspace names', () => {
  const candidate = {
    chat_id: 'chat_12345678', workspace_id: 'ws_12345678',
    title: '😀'.repeat(180), workspace_label: '😀'.repeat(120),
  };
  assert.ok(scratchpadConversationCandidateFromWire(candidate));
  assert.equal(scratchpadConversationCandidateFromWire({ ...candidate, title: '😀'.repeat(181) }), null);
  assert.equal(scratchpadConversationCandidateFromWire({ ...candidate, workspace_label: '😀'.repeat(121) }), null);
});

test('staged references accept the runtime Unicode display-name limit', () => {
  for (const reference of [CONVERSATION_REF, ANNOTATION_REF]) {
    assert.equal(isScratchRefPart({ ...reference, displayName: '😀'.repeat(255) }), true);
    assert.equal(isScratchRefPart({ ...reference, displayName: '😀'.repeat(256) }), false);
    assert.equal(isScratchRefPart({ ...reference, displayName: 'Unsafe\nname' }), false);
  }
});

test('plan selections are valid message annotation targets', () => {
  assert.equal(isAnnotationTarget({
    kind: 'message',
    chatId: 'chat_12345678',
    messageId: 'plan_implementation',
    role: 'plan',
    selectionStart: 3,
    selectionEnd: 12,
  }), true);
});

test('artifact comments name the artifact by id and round-trip the wire shape', () => {
  assert.deepEqual(
    annotationTargetFromWire({ kind: 'artifact', artifact_id: 'art_0123456789', revision: 'sha256:abc', start_line: 4, end_line: 9 }),
    { kind: 'artifact', artifactId: 'art_0123456789', revision: 'sha256:abc', startLine: 4, endLine: 9 },
  );
  for (const target of [
    { kind: 'artifact', artifactId: '../../etc/passwd', revision: 'r' },
    { kind: 'artifact', artifactId: 'art_0123456789', revision: '' },
    { kind: 'artifact', artifactId: 'art_0123456789', revision: 'r', startLine: 4 },
    { kind: 'artifact', artifactId: 'art_0123456789', revision: 'r', startLine: 5, endLine: 4 },
  ]) {
    assert.equal(isAnnotationTarget(target), false, JSON.stringify(target));
  }
});

const MANIFEST: ScratchDraftManifest = {
  version: 1,
  workspaceId: 'workspace 1',
  draftId: 'draft_abcdefgh',
  items: {},
  createdAt: '2026-07-15T00:00:00Z',
  updatedAt: '2026-07-15T00:00:00Z',
};

const WIRE_ITEM = {
  type: 'scratch_ref',
  scratch_type: REF.scratchType,
  ref_id: REF.refId,
  token: REF.token,
  provider_id: REF.providerId,
  display_name: REF.displayName,
  upload_id: ITEM.uploadId,
  target: {
    kind: 'local_content',
    content_id: REF.target.kind === 'local_content' ? REF.target.contentId : '',
    media_type: REF.target.kind === 'local_content' ? REF.target.mediaType : '',
    size_bytes: REF.target.kind === 'local_content' ? REF.target.sizeBytes : 0,
    sha256: REF.target.kind === 'local_content' ? REF.target.sha256 : '',
  },
  state: ITEM.state,
  created_at: ITEM.createdAt,
  updated_at: ITEM.updatedAt,
  claimed_chat_id: ITEM.claimedChatId,
};

const WIRE_MANIFEST = {
  version: 1,
  workspace_id: MANIFEST.workspaceId,
  draft_id: MANIFEST.draftId,
  items: {},
  created_at: MANIFEST.createdAt,
  updated_at: MANIFEST.updatedAt,
};

test('prompt socket preserves hosted image URLs alongside typed Scratchpad references', async () => {
  const socket = Object.create(ChatSocket.prototype) as ChatSocket;
  let payload: Record<string, unknown> | undefined;
  (socket as any).socket = {
    connected: true,
    timeout: (_ms: number) => ({
      emit: (
        _event: string,
        nextPayload: Record<string, unknown>,
        ack: (err: Error | null, value: { accepted: boolean }) => void,
      ) => {
        payload = nextPayload;
        ack(null, { accepted: true });
      },
    }),
  };

  await socket.sendPrompt('chat-1', `Review ${REF.token}`, {
    image_urls: ['https://images.example.test/receipt.png'],
    scratch_draft_id: 'draft_abcdefgh',
    scratch_refs: [{ scratch_type: REF.scratchType, ref_id: REF.refId }],
  });

  assert.deepEqual(payload?.image_urls, ['https://images.example.test/receipt.png']);
  assert.deepEqual(payload?.scratch_refs, [{ scratch_type: 'file', ref_id: 'ref_abcdefgh' }]);
});

test('scratch tokens require a registered type and opaque ref_ id', () => {
  assert.equal(createScratchToken('file', 'ref_abcdefgh'), 'scratch:file:ref_abcdefgh');
  assert.equal(parseScratchToken('scratch:retired_type:ref_abcdefgh'), null);
  assert.deepEqual(parseScratchToken('scratch:conversation:ref_conversation1'), {
    scratchType: 'conversation',
    refId: 'ref_conversation1',
  });
  assert.equal(parseScratchToken('scratch:other:ref_abcdefgh'), null);
  assert.equal(parseScratchToken('scratch:file:name.pdf'), null);
  assert.throws(() => createScratchToken('paste', 'short'), /ref_<opaque-id>/);
  assert.equal(isScratchRefPart(REF), true);
  assert.equal(isScratchRefPart(FOLDER_REF), true);
  assert.equal(isScratchRefPart(CONVERSATION_REF), true);
  assert.equal(isScratchRefPart(ANNOTATION_REF), true);
  assert.equal(isScratchRefPart({ ...ANNOTATION_REF, annotation: null }), false);
  assert.equal(isScratchRefPart({
    ...ANNOTATION_REF,
    annotation: {
      ...ANNOTATION_REF.annotation!,
      target: {
        kind: 'file',
        path: '../outside.txt',
        revision: 'sha256:revision',
      },
    },
  }), false);
  assert.equal(isScratchRefPart({ ...CONVERSATION_REF, providerId: 'local' }), false);
  assert.equal(isScratchRefPart({ ...REF, token: 'scratch:paste:ref_abcdefgh' }), false);
  assert.equal(isScratchRefPart({ ...REF, providerId: 'other-provider' }), false);
  assert.equal(isScratchRefPart({
    ...REF,
    target: { kind: 'external', resourceType: 'doc', resourceId: 'abcdefgh' },
  }), false);
  assert.deepEqual(scratchRefPartFromWire(WIRE_ITEM), REF);
  assert.deepEqual(scratchRefPartFromWire({
    type: 'scratch_ref',
    scratch_type: 'folder',
    ref_id: 'ref_folder1234',
    token: 'scratch:folder:ref_folder1234',
    provider_id: 'local',
    display_name: 'research',
    target: {
      kind: 'local_path',
      canonical_path: '/Users/test/research',
    },
  }), FOLDER_REF);
  assert.deepEqual(scratchRefPartFromWire({
    type: 'scratch_ref',
    scratch_type: 'annotation',
    ref_id: 'ref_annotation1',
    token: 'scratch:annotation:ref_annotation1',
    provider_id: 'annotation',
    display_name: 'Comment on message',
    target: {
      kind: 'local_content',
      content_id: 'sha256:annotation',
      media_type: 'text/markdown',
      size_bytes: 128,
      sha256: 'c'.repeat(64),
    },
    annotation: {
      comment: 'Correct this claim.',
      target: {
        kind: 'message',
        chat_id: 'chat_12345678',
        message_id: 'message_12345678',
        role: 'assistant',
        selection_start: 2,
        selection_end: 12,
      },
      quote_sha256: 'd'.repeat(64),
      quote_preview: 'selected text',
    },
  }), ANNOTATION_REF);
});

test('controller stages an annotation through the browser-safe runtime contract', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  const requestBodies: unknown[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push(request);
    const path = new URL(request.url).pathname;
    if (path.endsWith('/items/annotation')) {
      requestBodies.push(await request.clone().json());
    }
    const body = path.endsWith('/drafts')
      ? WIRE_MANIFEST
      : {
          type: 'scratch_ref',
          scratch_type: 'annotation',
          ref_id: ANNOTATION_REF.refId,
          token: ANNOTATION_REF.token,
          provider_id: ANNOTATION_REF.providerId,
          display_name: ANNOTATION_REF.displayName,
          target: {
            kind: 'local_content',
            content_id: ANNOTATION_REF.target.kind === 'local_content'
              ? ANNOTATION_REF.target.contentId
              : '',
            media_type: 'text/markdown',
            size_bytes: 128,
            sha256: 'c'.repeat(64),
          },
          annotation: {
            comment: ANNOTATION_REF.annotation?.comment,
            target: {
              kind: 'file',
              path: 'src/app.ts',
              revision: 'sha256:revision',
              start_line: 3,
              end_line: 5,
            },
            quote_sha256: 'd'.repeat(64),
            quote_preview: 'const oldName = true;',
          },
          upload_id: null,
          state: 'open',
          created_at: ITEM.createdAt,
          updated_at: ITEM.updatedAt,
          claimed_chat_id: null,
        };
    return new Response(JSON.stringify(body), {
      status: 201,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const result = await new ScratchpadController(
      'http://runtime.test',
      'workspace 1',
    ).stageAnnotation({
      comment: 'Correct this claim.',
      target: {
        kind: 'file',
        path: 'src/app.ts',
        revision: 'sha256:revision',
        startLine: 3,
        endLine: 5,
      },
      quotedText: 'const oldName = true;',
    });

    const body = requestBodies[0];
    assert.equal(result.scratchType, 'annotation');
    assert.deepEqual(body, {
      comment: 'Correct this claim.',
      target: {
        kind: 'file',
        path: 'src/app.ts',
        revision: 'sha256:revision',
        start_line: 3,
        end_line: 5,
      },
      quoted_text: 'const oldName = true;',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('scratch token scanning never accepts a shorter reference-id prefix', () => {
  assert.deepEqual(findScratchTokenSpans(`Review ${REF.token}`), [{
    scratchType: 'file',
    refId: REF.refId,
    token: REF.token,
    start: 7,
    end: 7 + REF.token.length,
  }]);
  assert.deepEqual(findScratchTokenSpans(`Review ${REF.token}evil`), [{
    scratchType: 'file',
    refId: `${REF.refId}evil`,
    token: `${REF.token}evil`,
    start: 7,
    end: 7 + REF.token.length + 4,
  }]);
  assert.equal(
    findScratchTokenSpans(`Review ${REF.token}evil`).some(({ token }) => token === REF.token),
    false,
  );
});

test('controller stages a local folder path without uploading bytes', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  const bodies: unknown[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push(request);
    bodies.push(await request.clone().json());
    const path = new URL(request.url).pathname;
    const body = path.endsWith('/drafts')
      ? WIRE_MANIFEST
      : {
          type: 'scratch_ref',
          scratch_type: 'folder',
          ref_id: 'ref_folder1234',
          token: 'scratch:folder:ref_folder1234',
          provider_id: 'local',
          display_name: 'research',
          target: {
            kind: 'local_path',
            canonical_path: '/Users/test/research',
          },
          upload_id: null,
          state: 'open',
          created_at: ITEM.createdAt,
          updated_at: ITEM.updatedAt,
          claimed_chat_id: null,
        };
    return new Response(JSON.stringify(body), {
      status: path.endsWith('/drafts') ? 201 : 201,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const result = await new ScratchpadController(
      'http://runtime.test',
      'workspace 1',
    ).stageLocalPath({
      scratchType: 'folder',
      displayName: 'research',
      path: '/Users/test/research',
    });

    assert.equal(result.token, 'scratch:folder:ref_folder1234');
    assert.equal(
      new URL(requests[1]?.url ?? '').pathname.endsWith('/items/local-path'),
      true,
    );
    assert.deepEqual(bodies[1], {
      scratch_type: 'folder',
      display_name: 'research',
      path: '/Users/test/research',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('controller stages a previous conversation through its dedicated runtime route', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  const bodies: unknown[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push(request);
    if (request.method !== 'GET') bodies.push(await request.clone().json());
    const path = new URL(request.url).pathname;
    const body = path.endsWith('/drafts')
      ? WIRE_MANIFEST
      : {
          type: 'scratch_ref',
          scratch_type: 'conversation',
          ref_id: CONVERSATION_REF.refId,
          token: CONVERSATION_REF.token,
          provider_id: CONVERSATION_REF.providerId,
          display_name: CONVERSATION_REF.displayName,
          target: {
            kind: 'local_content',
            content_id: CONVERSATION_REF.target.kind === 'local_content'
              ? CONVERSATION_REF.target.contentId
              : '',
            media_type: 'text/markdown',
            size_bytes: 42,
            sha256: 'b'.repeat(64),
          },
          upload_id: null,
          state: 'open',
          created_at: ITEM.createdAt,
          updated_at: ITEM.updatedAt,
          claimed_chat_id: null,
        };
    return new Response(JSON.stringify(body), {
      status: 201,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const result = await new ScratchpadController(
      'http://runtime.test',
      'workspace 1',
    ).stageConversation({ sourceChatId: 'chat_source123' });

    assert.equal(result.token, CONVERSATION_REF.token);
    assert.equal(new URL(requests[1]?.url ?? '').pathname.endsWith('/items/conversation'), true);
    assert.deepEqual(bodies, [
      { draft_id: null },
      { source_chat_id: 'chat_source123' },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('controller discovers current-user conversations across Runtime workspaces', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push(request);
    return new Response(JSON.stringify({
      items: [
        {
          chat_id: 'chat_source123',
          title: 'Architecture review',
          workspace_id: 'ws_other123',
          workspace_label: 'other-project',
          created_at: '2026-08-01T00:00:00Z',
          updated_at: '2026-08-02T00:00:00Z',
        },
      ],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const controller = new ScratchpadController('http://runtime.test', 'workspace 1');
    const recent = await controller.listRecentConversations();
    const searched = await controller.searchConversations('architecture');

    for (const response of [recent, searched]) {
      assert.equal(response.items[0]?.chatId, 'chat_source123');
      assert.equal(response.items[0]?.workspaceId, 'ws_other123');
      assert.equal(response.items[0]?.workspaceLabel, 'other-project');
    }
    assert.equal(new URL(requests[0]?.url ?? '').pathname.endsWith(
      '/providers/conversation/recent',
    ), true);
    assert.equal(new URL(requests[1]?.url ?? '').pathname.endsWith(
      '/providers/conversation/search',
    ), true);
    assert.equal(new URL(requests[1]?.url ?? '').searchParams.get('q'), 'architecture');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('provider availability uses the canonical runtime identity and auth headers', async () => {
  const originalFetch = globalThis.fetch;
  const originalIdentity = runtimeClientIdentity();
  const originalAuthorization = runtimeAuthHeaders().Authorization;
  const requests: Request[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(input instanceof Request ? input : new Request(input, init));
    return new Response(JSON.stringify({
      providers: [{
        provider_id: 'local',
        label: 'Local File',
        available: true,
        supported_types: ['file', 'paste'],
        reason: null,
      }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    configureRuntimeClientIdentity({
      name: 'desktop',
      version: '26.703.0-test',
      variant: 'dev',
    });
    configureRuntimeAuthToken('provider-runtime-token', 'http://runtime.test');

    const providers = await new ScratchpadController(
      'http://runtime.test',
      'workspace 1',
    ).listProviders();

    assert.deepEqual(providers, [{
      providerId: 'local',
      label: 'Local File',
      available: true,
      supportedTypes: ['file', 'paste'],
      reason: null,
    }]);
    assert.equal(requests[0]?.headers.get('X-Cairnly-Client-Name'), 'desktop');
    assert.equal(requests[0]?.headers.get('X-Cairnly-Client-Version'), '26.703.0-test');
    assert.equal(requests[0]?.headers.get('X-Cairnly-Client-Variant'), 'dev');
    assert.equal(requests[0]?.headers.get('Authorization'), 'Bearer provider-runtime-token');
  } finally {
    globalThis.fetch = originalFetch;
    configureRuntimeClientIdentity(originalIdentity);
    configureRuntimeAuthToken(null, 'http://runtime.test');
    configureRuntimeAuthToken(
      originalAuthorization?.startsWith('Bearer ')
        ? originalAuthorization.slice('Bearer '.length)
        : null,
    );
  }
});

test('controller streams a raw Blob with progress to the typed local route', async () => {
  const originalFetch = globalThis.fetch;
  const originalIdentity = runtimeClientIdentity();
  const originalAuthorization = runtimeAuthHeaders().Authorization;
  const fetchRequests: Request[] = [];
  const fetchBodies: unknown[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    fetchRequests.push(request);
    fetchBodies.push(await request.clone().json());
    return new Response(JSON.stringify(WIRE_MANIFEST), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  let openedUrl = '';
  let sentBody: Document | XMLHttpRequestBodyInit | null = null;
  const headers = new Map<string, string>();
  const fake = {
    upload: { onprogress: null as ((event: ProgressEvent) => void) | null },
    status: 200,
    statusText: 'OK',
    responseText: JSON.stringify(WIRE_ITEM),
    onerror: null as (() => void) | null,
    onabort: null as (() => void) | null,
    onload: null as (() => void) | null,
    open(_method: string, url: string) {
      openedUrl = url;
    },
    setRequestHeader(key: string, value: string) {
      headers.set(key, value);
    },
    getResponseHeader() {
      return null;
    },
    abort() {
      this.onabort?.();
    },
    send(body: Document | XMLHttpRequestBodyInit | null) {
      sentBody = body;
      this.upload.onprogress?.({
        loaded: 2,
        total: 4,
        lengthComputable: true,
      } as ProgressEvent);
      this.onload?.();
    },
  };
  const progress: Array<number | null> = [];

  try {
    configureRuntimeClientIdentity({
      name: 'desktop',
      version: '26.703.0-test',
      variant: 'dev',
    });
    configureRuntimeAuthToken('scratchpad-runtime-token', 'http://runtime.test');
    const controller = new ScratchpadController('http://runtime.test/', 'workspace 1', {
      xhrFactory: () => fake as unknown as XMLHttpRequest,
    });
    const blob = new Blob(['data'], { type: 'application/pdf' });
    const result = await controller.stageLocal({
      uploadId: 'upload_controller_stream',
      scratchType: 'file',
      displayName: 'report 2026.pdf',
      mediaType: 'application/pdf',
      content: blob,
      onProgress: (event) => progress.push(event.percent),
    });

    assert.equal(result.token, REF.token);
    assert.equal(result.uploadId, ITEM.uploadId);
    assert.equal(sentBody, blob);
    assert.deepEqual(progress, [50]);
    assert.match(openedUrl, /^http:\/\/runtime\.test\/api\/workspaces\/workspace%201\/scratchpad\/drafts\/draft_abcdefgh\/items\/local\?/);
    const uploadUrl = new URL(openedUrl);
    assert.equal(uploadUrl.searchParams.get('scratch_type'), 'file');
    assert.equal(uploadUrl.searchParams.get('upload_id'), 'upload_controller_stream');
    assert.equal(uploadUrl.searchParams.get('display_name'), 'report 2026.pdf');
    assert.equal(uploadUrl.searchParams.get('media_type'), 'application/pdf');
    assert.equal(headers.get('Content-Type'), 'application/pdf');
    assert.equal(headers.get('X-Cairnly-Client-Name'), 'desktop');
    assert.equal(headers.get('X-Cairnly-Client-Version'), '26.703.0-test');
    assert.equal(headers.get('X-Cairnly-Client-Variant'), 'dev');
    assert.equal(headers.get('Authorization'), 'Bearer scratchpad-runtime-token');
    assert.equal(fetchRequests.length, 1);
    assert.equal(fetchRequests[0]?.method, 'POST');
    assert.equal(fetchRequests[0]?.headers.get('X-Cairnly-Client-Name'), 'desktop');
    assert.equal(fetchRequests[0]?.headers.get('X-Cairnly-Client-Version'), '26.703.0-test');
    assert.equal(fetchRequests[0]?.headers.get('X-Cairnly-Client-Variant'), 'dev');
    assert.equal(fetchRequests[0]?.headers.get('Authorization'), 'Bearer scratchpad-runtime-token');
    assert.deepEqual(fetchBodies[0], { draft_id: null });
  } finally {
    globalThis.fetch = originalFetch;
    configureRuntimeClientIdentity(originalIdentity);
    configureRuntimeAuthToken(null, 'http://runtime.test');
    configureRuntimeAuthToken(
      originalAuthorization?.startsWith('Bearer ')
        ? originalAuthorization.slice('Bearer '.length)
        : null,
    );
  }
});

test('controller rejects an unsafe upload id before creating a draft', async () => {
  const controller = new ScratchpadController('http://runtime.test', 'workspace 1');
  await assert.rejects(
    controller.stageLocal({
      uploadId: 'unsafe.upload.id',
      scratchType: 'file',
      displayName: 'report.pdf',
      mediaType: 'application/pdf',
      content: new Blob(['data'], { type: 'application/pdf' }),
    }),
    /stable URL-safe identifiers/,
  );
  assert.equal(controller.draftId, null);
});

test('controller restores a soft-abandoned item through the typed runtime route', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push(request);
    const path = new URL(request.url).pathname;
    const state = path.endsWith('/restore') ? 'open' : 'abandoned';
    return new Response(JSON.stringify({ ...WIRE_ITEM, state }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const controller = new ScratchpadController('http://runtime.test', 'workspace 1');
    const abandoned = await controller.abandon('draft_abcdefgh', REF.refId);
    const restored = await controller.restore('draft_abcdefgh', REF.refId);

    assert.equal(abandoned.state, 'abandoned');
    assert.equal(restored.state, 'open');
    assert.deepEqual(requests.map((request) => ({
      method: request.method,
      path: new URL(request.url).pathname,
    })), [
      {
        method: 'POST',
        path: `/api/workspaces/workspace%201/scratchpad/drafts/draft_abcdefgh/items/${REF.refId}/abandon`,
      },
      {
        method: 'POST',
        path: `/api/workspaces/workspace%201/scratchpad/drafts/draft_abcdefgh/items/${REF.refId}/restore`,
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('controller rejects malformed restore identities before transport', async () => {
  const controller = new ScratchpadController('http://runtime.test', 'workspace 1');
  await assert.rejects(
    controller.restore('bad-draft', REF.refId),
    /restore requires valid draft and reference IDs/,
  );
  await assert.rejects(
    controller.restore('draft_abcdefgh', 'bad-ref'),
    /restore requires valid draft and reference IDs/,
  );
});

test('attachment URLs address the local or tunneled runtime without exposing credentials or storage paths', () => {
  for (const runtimeUrl of ['http://127.0.0.1:54321', 'http://127.0.0.1:54329']) {
    const controller = new ScratchpadController(runtimeUrl + '/', 'workspace 1');
    assert.equal(controller.draftContentUrl('draft_abcdefgh', REF.refId),
      `${runtimeUrl}/api/workspaces/workspace%201/scratchpad/drafts/draft_abcdefgh/items/${REF.refId}/content`);
    assert.equal(controller.chatContentUrl('chat_abcdefgh', REF.refId),
      `${runtimeUrl}/api/workspaces/workspace%201/scratchpad/chats/chat_abcdefgh/items/${REF.refId}/content`);
    assert.throws(() => controller.draftContentUrl('../draft', REF.refId));
    assert.throws(() => controller.chatContentUrl('../chat', REF.refId));
    assert.throws(() => controller.chatContentUrl('chat_abcdefgh', '../ref'));
  }
});

test('controller loads authenticated draft and Chat attachment content', async () => {
  const originalFetch = globalThis.fetch;
  const originalIdentity = runtimeClientIdentity();
  const originalAuthorization = runtimeAuthHeaders().Authorization;
  const requests: Request[] = [];
  const imageBytes = new Uint8Array([137, 80, 78, 71]);
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push(request);
    const isImage = new URL(request.url).pathname.endsWith('/image');
    return new Response(isImage ? imageBytes : 'attachment text', {
      status: 200,
      headers: {
        'Content-Type': isImage ? 'image/png' : 'text/plain',
        'Content-Length': isImage ? String(imageBytes.byteLength) : '15',
      },
    });
  }) as typeof fetch;

  try {
    configureRuntimeClientIdentity({
      name: 'desktop',
      version: '26.703.0-test',
      variant: 'dev',
    });
    configureRuntimeAuthToken('preview-runtime-token', 'http://runtime.test');
    const controller = new ScratchpadController('http://runtime.test', 'workspace 1');

    const draftImage = await controller.loadDraftImage('draft_abcdefgh', REF.refId);
    const draftContent = await controller.loadDraftText('draft_abcdefgh', REF.refId, 1024);
    const chatImage = await controller.loadChatImage('chat_abcdefgh', REF.refId);
    const chatContent = await controller.loadChatText('chat_abcdefgh', REF.refId, 1024);

    assert.equal(draftImage.type, 'image/png');
    assert.deepEqual(new Uint8Array(await draftImage.arrayBuffer()), imageBytes);
    assert.equal(draftContent, 'attachment text');
    assert.equal(chatImage.type, 'image/png');
    assert.equal(chatContent, 'attachment text');
    assert.deepEqual(requests.map((request) => new URL(request.url).pathname), [
      `/api/workspaces/workspace%201/scratchpad/drafts/draft_abcdefgh/items/${REF.refId}/image`,
      `/api/workspaces/workspace%201/scratchpad/drafts/draft_abcdefgh/items/${REF.refId}/content`,
      `/api/workspaces/workspace%201/scratchpad/chats/chat_abcdefgh/items/${REF.refId}/image`,
      `/api/workspaces/workspace%201/scratchpad/chats/chat_abcdefgh/items/${REF.refId}/content`,
    ]);
    for (const request of requests) {
      assert.equal(request.headers.get('X-Cairnly-Client-Name'), 'desktop');
      assert.equal(request.headers.get('X-Cairnly-Client-Version'), '26.703.0-test');
      assert.equal(request.headers.get('X-Cairnly-Client-Variant'), 'dev');
      assert.equal(request.headers.get('Authorization'), 'Bearer preview-runtime-token');
      assert.equal(request.cache, 'no-store');
    }
  } finally {
    globalThis.fetch = originalFetch;
    configureRuntimeClientIdentity(originalIdentity);
    configureRuntimeAuthToken(null, 'http://runtime.test');
    configureRuntimeAuthToken(
      originalAuthorization?.startsWith('Bearer ')
        ? originalAuthorization.slice('Bearer '.length)
        : null,
    );
  }
});

test('controller bounds Scratchpad text previews before decoding', async () => {
  const originalFetch = globalThis.fetch;
  let responseCancelled = false;
  globalThis.fetch = (async () => new Response(new ReadableStream({
    cancel: () => {
      responseCancelled = true;
    },
  }), {
    status: 200,
    headers: { 'Content-Type': 'text/plain', 'Content-Length': '9' },
  })) as typeof fetch;

  try {
    const controller = new ScratchpadController('http://runtime.test', 'workspace 1');
    await assert.rejects(
      controller.loadDraftText('draft_abcdefgh', REF.refId, 4),
      /exceeds 4 bytes/,
    );
    assert.equal(responseCancelled, true);
    await assert.rejects(
      controller.loadChatText('chat_abcdefgh', REF.refId, 0),
      /size limit is invalid/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('controller cancels oversized chunked text without consuming the remaining body', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const headers of [{}, { 'Content-Length': '1' }] as Record<string, string>[]) {
      let responseCancelled = false;
      let chunksRead = 0;
      globalThis.fetch = (async () => new Response(new ReadableStream({
        pull(controller) {
          chunksRead += 1;
          controller.enqueue(new Uint8Array([97, 98, 99]));
          if (chunksRead === 20) controller.close();
        },
        cancel() { responseCancelled = true; },
      }, { highWaterMark: 0 }), { headers })) as typeof fetch;
      const controller = new ScratchpadController('http://runtime.test', 'workspace 1');
      await assert.rejects(controller.loadChatText('chat_abcdefgh', REF.refId, 4), /exceeds 4 bytes/);
      assert.equal(responseCancelled, true);
      assert.equal(chunksRead, 2);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('controller decodes UTF-8 split across text chunks at the exact byte limit', async () => {
  const originalFetch = globalThis.fetch;
  const bytes = new TextEncoder().encode('A💡中');
  globalThis.fetch = (async () => new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    },
  }))) as typeof fetch;
  try {
    const controller = new ScratchpadController('http://runtime.test', 'workspace 1');
    assert.equal(await controller.loadDraftText('draft_abcdefgh', REF.refId, bytes.length), 'A💡中');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('controller rejects unsafe or non-image preview responses', async () => {
  const originalFetch = globalThis.fetch;
  let transportCalls = 0;
  let responseCancelled = false;
  globalThis.fetch = (async () => {
    transportCalls += 1;
    return new Response(new ReadableStream({
      cancel() { responseCancelled = true; },
    }), {
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
    });
  }) as typeof fetch;

  try {
    const controller = new ScratchpadController('http://runtime.test', 'workspace 1');
    await assert.rejects(
      controller.loadChatImage('../other-chat', REF.refId),
      /Chat ID is invalid/,
    );
    await assert.rejects(
      controller.loadDraftImage('draft_abcdefgh', 'bad-ref'),
      /valid draft and reference IDs/,
    );
    assert.equal(transportCalls, 0);
    await assert.rejects(
      controller.loadChatImage('chat_abcdefgh', REF.refId),
      /returned non-image content/,
    );
    assert.equal(transportCalls, 1);
    assert.equal(responseCancelled, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('stream manager sends typed scratch references and keeps metadata in the optimistic message', async () => {
  const manager = new ChatStreamManager();
  let promptOptions: PromptOptions | undefined;
  let handler: ChatEventHandler | undefined;
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => ({ status: 'joined' }),
    sendPrompt: async (_chatId: string, _prompt: string, options?: PromptOptions) => {
      promptOptions = options;
      return { accepted: true, stream_id: 'stream-1' };
    },
    onChatEvent: (_chatId: string, nextHandler: ChatEventHandler) => {
      handler = nextHandler;
    },
    offChatEvent: () => {},
  };

  const acceptedPromise = manager.send(
    'chat-1',
    `Review ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    {
      scratchDraftId: 'draft_abcdefgh',
      scratchRefs: [REF],
    },
  );
  const beforeCommit = await Promise.race([
    acceptedPromise,
    new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending'))),
  ]);
  assert.equal(beforeCommit, 'pending');
  for (let attempt = 0; attempt < 20 && !handler; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(handler);
  handler('prompt_committed', {
    chat_id: 'chat-1',
    stream_id: 'stream-1',
    submission_id: promptOptions?.submission_id,
    user_message_id: 'user-message-1',
  });
  const accepted = await acceptedPromise;

  assert.equal(accepted, true);
  assert.equal(promptOptions?.scratch_draft_id, 'draft_abcdefgh');
  assert.deepEqual(promptOptions?.scratch_refs, [
    { scratch_type: 'file', ref_id: 'ref_abcdefgh' },
  ]);
  const user = manager.getState('chat-1').messages[0];
  assert.deepEqual(user?.contentParts.at(-1), REF);
  assert.equal(manager.getState('chat-1').messages.length, 2);
});

test('stream manager preserves the draft when the runtime errors before durable commit', async () => {
  const manager = new ChatStreamManager();
  let handler: ChatEventHandler | undefined;
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => ({ status: 'joined' }),
    sendPrompt: async () => ({ accepted: true, stream_id: 'stream-1' }),
    onChatEvent: (_chatId: string, nextHandler: ChatEventHandler) => {
      handler = nextHandler;
    },
    offChatEvent: () => {},
  };

  const acceptedPromise = manager.send(
    'chat-claim-error',
    `Review ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );
  for (let attempt = 0; attempt < 50 && !handler; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(handler);
  handler('error', {
    chat_id: 'chat-claim-error',
    stream_id: 'stream-1',
    error: 'Scratchpad claim rejected',
    code: 'scratchpad_reference_abandoned',
  });

  assert.equal(await acceptedPromise, false);
  assert.equal(manager.getState('chat-claim-error').error, 'Scratchpad claim rejected');
  assert.deepEqual(manager.getState('chat-claim-error').messages, []);
});

test('stream manager accepts a durable prompt even when model setup fails afterward', async () => {
  const manager = new ChatStreamManager();
  let handler: ChatEventHandler | undefined;
  let submissionId: string | undefined;
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => ({ status: 'joined' }),
    sendPrompt: async (_chatId: string, _prompt: string, options?: PromptOptions) => {
      submissionId = options?.submission_id;
      return { accepted: true, stream_id: 'stream-1', submission_id: submissionId };
    },
    onChatEvent: (_chatId: string, nextHandler: ChatEventHandler) => {
      handler = nextHandler;
    },
    offChatEvent: () => {},
  };

  const acceptedPromise = manager.send(
    'chat-model-error',
    `Review ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );
  for (let attempt = 0; attempt < 50 && !handler; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(handler);
  handler('prompt_committed', {
    chat_id: 'chat-model-error',
    stream_id: 'stream-1',
    submission_id: submissionId,
    user_message_id: 'user-message-1',
  });
  handler('error', {
    chat_id: 'chat-model-error',
    stream_id: 'stream-1',
    error: 'Provider authorization failed',
  });

  assert.equal(await acceptedPromise, true);
  assert.equal(manager.getState('chat-model-error').status, 'error');
  assert.deepEqual(
    manager.getState('chat-model-error').messages[0]?.contentParts.at(-1),
    REF,
  );
});

test('stream manager times out without cancelling a possibly committed turn', async () => {
  const manager = new ChatStreamManager({ promptCommitTimeoutMs: 5 });
  let cancelled = false;
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => ({ status: 'joined' }),
    sendPrompt: async () => ({ accepted: true, stream_id: 'stream-1' }),
    onChatEvent: () => {},
    offChatEvent: () => {},
    cancel: () => {
      cancelled = true;
    },
  };

  const accepted = await manager.send(
    'chat-commit-timeout',
    `Review ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );

  assert.equal(accepted, false);
  assert.equal(cancelled, false);
  assert.match(manager.getState('chat-commit-timeout').error ?? '', /commit timed out/);
  assert.deepEqual(manager.getState('chat-commit-timeout').messages, []);
});

test('stream manager reuses a reconnecting socket when another chat opens', async () => {
  const manager = new ChatStreamManager({ promptCommitTimeoutMs: 1_000 });
  let submissionId: string | undefined;
  let joinCount = 0;
  let reconnected = false;
  let resolveReconnect: (() => void) | undefined;
  (manager as any).runtimeUrl = 'http://runtime.test';
  const socket = {
    connected: true,
    joinChat: async (chatId: string) => {
      joinCount += 1;
      if (chatId !== 'chat-disconnect' || !reconnected) return { status: 'joined' };
      return {
        status: 'joined',
        active_stream_id: 'stream-1',
        snapshot: {
          type: 'stream_snapshot',
          chat_id: 'chat-disconnect',
          stream_id: 'stream-1',
          submission_id: submissionId,
          seq: 2,
          status: 'streaming',
          assistant_content: '',
          assistant_parts: [],
          prompt_committed: true,
          user_message_id: 'user-message-1',
        },
      };
    },
    sendPrompt: async (_chatId: string, _prompt: string, options?: PromptOptions) => {
      submissionId = options?.submission_id;
      return { accepted: true, stream_id: 'stream-1', submission_id: submissionId };
    },
    onChatEvent: () => {},
    offChatEvent: () => {},
    syncBackgroundTasks: () => {},
    updateAuth: () => {},
    reconnect: () => {},
    waitUntilConnected: () => new Promise<void>((resolve) => {
      resolveReconnect = resolve;
    }),
    resumeStream: async () => ({ status: 'no_active_stream' }),
    close: () => {
      throw new Error('A reconnecting same-runtime socket must not be closed');
    },
  };
  (manager as any).socket = socket;

  const acceptedPromise = manager.send(
    'chat-disconnect',
    `Review ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );
  for (let attempt = 0; attempt < 50 && !submissionId; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(submissionId);
  socket.connected = false;
  (manager as any).handleSocketDisconnect('transport close');

  const whileDisconnected = await Promise.race([
    acceptedPromise,
    new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending'))),
  ]);
  assert.equal(whileDisconnected, 'pending');

  const openOtherChat = manager.openChat('chat-other');
  const whileReconnecting = await Promise.race([
    openOtherChat.then(() => 'opened' as const),
    new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending'))),
  ]);
  assert.equal(whileReconnecting, 'pending');

  reconnected = true;
  socket.connected = true;
  resolveReconnect?.();
  await openOtherChat;
  await (manager as any).handleReconnect();

  assert.equal(await acceptedPromise, true);
  assert.equal(manager.getState('chat-disconnect').messages[0]?.content, `Review ${REF.token}`);
  assert.equal(joinCount, 3);
});

test('scratch draft retries reuse one collision-resistant submission id', async () => {
  const ids: string[] = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const manager = new ChatStreamManager();
    (manager as any).runtimeUrl = 'http://runtime.test';
    (manager as any).socket = {
      connected: true,
      joinChat: async () => ({ status: 'joined' }),
      sendPrompt: async (_chatId: string, _prompt: string, options?: PromptOptions) => {
        ids.push(options?.submission_id ?? '');
        return { accepted: false, error: 'retryable' };
      },
      onChatEvent: () => {},
      offChatEvent: () => {},
    };
    await manager.send(
      'chat-stable',
      `Review ${REF.token}`,
      { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
      { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
    );
  }

  assert.match(ids[0] ?? '', /^sub_[a-f0-9]{64}$/);
  assert.equal(ids[1], ids[0]);
});

test('stream manager admits only one concurrent prompt per chat', async () => {
  const manager = new ChatStreamManager();
  let releaseJoin: ((ack: { status: string }) => void) | undefined;
  let joinCount = 0;
  let handlerCount = 0;
  let handler: ChatEventHandler | undefined;
  let submissionId: string | undefined;
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => {
      joinCount += 1;
      return new Promise<{ status: string }>((resolve) => {
        releaseJoin = resolve;
      });
    },
    sendPrompt: async (_chatId: string, _prompt: string, options?: PromptOptions) => {
      submissionId = options?.submission_id;
      return { accepted: true, stream_id: 'stream-1', submission_id: submissionId };
    },
    onChatEvent: (_chatId: string, nextHandler: ChatEventHandler) => {
      handlerCount += 1;
      handler = nextHandler;
    },
    offChatEvent: () => {},
  };

  const first = manager.send(
    'chat-concurrent',
    `First ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );
  const second = manager.send(
    'chat-concurrent',
    `Second ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );

  assert.equal(await second, false);
  for (let attempt = 0; attempt < 50 && !releaseJoin; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(releaseJoin);
  releaseJoin({ status: 'joined' });
  for (let attempt = 0; attempt < 50 && !handler; attempt += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(handler);
  handler('prompt_committed', {
    chat_id: 'chat-concurrent',
    stream_id: 'stream-1',
    submission_id: submissionId,
    user_message_id: 'user-message-1',
  });

  assert.equal(await first, true);
  assert.equal(joinCount, 1);
  // Ambient (idle-event) handler + the live prompt handler.
  assert.equal(handlerCount, 2);
  assert.equal(manager.getState('chat-concurrent').messages.length, 2);
  assert.equal(manager.getState('chat-concurrent').messages[0]?.content, `First ${REF.token}`);
});

test('stream manager releases a pending submission when its chat closes', async () => {
  const manager = new ChatStreamManager();
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => ({ status: 'joined' }),
    leaveChat: () => {},
    sendPrompt: async () => ({ accepted: true, stream_id: 'stream-1' }),
    onChatEvent: () => {},
    offChatEvent: () => {},
  };

  const acceptedPromise = manager.send(
    'chat-close',
    `Review ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  manager.closeChat('chat-close');

  assert.equal(await acceptedPromise, false);
  assert.match(manager.getState('chat-close').error ?? '', /Chat closed/);
  assert.deepEqual(manager.getState('chat-close').messages, []);
});

test('stream manager reports prompt rejection so callers can retain Scratchpad drafts', async () => {
  const manager = new ChatStreamManager();
  (manager as any).runtimeUrl = 'http://runtime.test';
  (manager as any).socket = {
    connected: true,
    joinChat: async () => ({ status: 'joined' }),
    sendPrompt: async () => ({ accepted: false, error: 'Scratchpad claim rejected' }),
    onChatEvent: () => {},
    offChatEvent: () => {},
  };

  const accepted = await manager.send(
    'chat-rejected',
    `Review ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );

  assert.equal(accepted, false);
  assert.equal(manager.getState('chat-rejected').status, 'error');
  assert.equal(manager.getState('chat-rejected').error, 'Scratchpad claim rejected');
  assert.deepEqual(manager.getState('chat-rejected').messages, []);
});

test('stream manager reports offline submission so callers can retain Scratchpad drafts', async () => {
  const manager = new ChatStreamManager();

  const accepted = await manager.send(
    'chat-offline',
    `Review ${REF.token}`,
    { mode: 'edit', llm_id: 'llm-1', extra_tool_server_ids: [] },
    { scratchDraftId: 'draft_abcdefgh', scratchRefs: [REF] },
  );

  assert.equal(accepted, false);
  assert.equal(manager.getState('chat-offline').status, 'error');
  assert.equal(manager.getState('chat-offline').error, 'Runtime URL not set');
});

test('history hydration normalizes snake_case wire refs to the public contract', () => {
  const record = {
    message_id: 'message-1',
    chat_id: 'chat-1',
    role: 'user',
    content: REF.token,
    content_parts: [
      { type: 'text', text: REF.token },
      WIRE_ITEM,
    ],
    metadata: {},
    variant_count: 1,
  } as ChatMessageRecord;

  const messages = restoreStructuredMessages([record]);
  assert.deepEqual(messages[0]?.contentParts.at(-1), REF);
});

test('cancelled raw upload can be retried against the same persisted draft', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(WIRE_MANIFEST), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })) as typeof fetch;

  const abortController = new AbortController();
  let attempt = 0;
  const openedUrls: string[] = [];
  const xhrFactory = () => {
    attempt += 1;
    const currentAttempt = attempt;
    const fake = {
      upload: { onprogress: null as ((event: ProgressEvent) => void) | null },
      status: 200,
      statusText: 'OK',
      responseText: JSON.stringify(WIRE_ITEM),
      onerror: null as (() => void) | null,
      onabort: null as (() => void) | null,
      onload: null as (() => void) | null,
      open(_method: string, url: string) { openedUrls.push(url); },
      setRequestHeader() {},
      getResponseHeader() { return null; },
      abort() { this.onabort?.(); },
      send() {
        if (currentAttempt === 1) abortController.abort();
        else this.onload?.();
      },
    };
    return fake as unknown as XMLHttpRequest;
  };

  try {
    const controller = new ScratchpadController('http://runtime.test', 'workspace 1', { xhrFactory });
    const content = new Blob(['data'], { type: 'application/pdf' });
    await assert.rejects(
      controller.stageLocal({
        uploadId: 'upload_controller_retry',
        scratchType: 'file',
        displayName: 'report.pdf',
        mediaType: content.type,
        content,
        signal: abortController.signal,
      }),
      (error: unknown) => error instanceof DOMException && error.name === 'AbortError',
    );
    assert.equal(controller.draftId, MANIFEST.draftId);

    const retried = await controller.stageLocal({
      uploadId: 'upload_controller_retry',
      scratchType: 'file',
      displayName: 'report.pdf',
      mediaType: content.type,
      content,
    });
    assert.equal(retried.refId, ITEM.refId);
    assert.equal(attempt, 2);
    assert.deepEqual(openedUrls.map((url) => new URL(url).searchParams.get('upload_id')), [
      'upload_controller_retry',
      'upload_controller_retry',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('raw upload errors unwrap FastAPI detail envelopes', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(WIRE_MANIFEST), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })) as typeof fetch;

  const fake = {
    upload: { onprogress: null },
    status: 409,
    statusText: 'Conflict',
    responseText: JSON.stringify({
      detail: {
        code: 'scratch_reference_mismatch',
        message: 'Typed reference mismatch',
      },
    }),
    onerror: null as (() => void) | null,
    onabort: null as (() => void) | null,
    onload: null as (() => void) | null,
    open() {},
    setRequestHeader() {},
    getResponseHeader() { return 'request-1'; },
    abort() { this.onabort?.(); },
    send() { this.onload?.(); },
  };

  try {
    const controller = new ScratchpadController('http://runtime.test', 'workspace 1', {
      xhrFactory: () => fake as unknown as XMLHttpRequest,
    });
    await assert.rejects(
      controller.stageLocal({
        uploadId: 'upload_controller_error',
        scratchType: 'file',
        displayName: 'report.pdf',
        mediaType: 'application/pdf',
        content: new Blob(['data'], { type: 'application/pdf' }),
      }),
      (error: unknown) => isRuntimeError(error)
        && error.code === 'scratch_reference_mismatch'
        && error.message === 'Typed reference mismatch'
        && error.request_id === 'request-1',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
