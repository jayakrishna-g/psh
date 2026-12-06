// Production selection UI, composer, reference nodes, history, and highlight
// registry. Only runtime staging, read-only IPC, and transcript data are
// controlled. No authenticated runtime or workspace is contacted.
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { Toaster } from 'sonner';
import type { ChatSummary } from 'cairnly-runtime-bindings/types';
import translations from '../../../../../packages/localization/renderer/en/chat.json';
import {
  registerComposerAnnotationHandler,
  type ComposerAnnotationRequest,
} from '../../../src/renderer/src/chat-dock/dock-actions';
import {
  AnnotationHighlightMarker,
  AnnotationInlineComposer,
  MessageAnnotationSelection,
  type RetainedAnnotation,
} from '../../../src/renderer/src/features/chat/components/annotation-composer-popover';
import {
  ComposerEditor,
  type ComposerEditorHandle,
} from '../../../src/renderer/src/features/chat/composer/ComposerEditor';
import type { ComposerScratchReference } from '../../../src/renderer/src/features/chat/composer/nodes/ComposerScratchRefNode';
import {
  applyAnnotationLifecycleEvent,
  publishAnnotationReferenceReplacement,
  retainAnnotationReference,
  subscribeAnnotationLifecycle,
} from '../../../src/renderer/src/features/chat/annotations/annotation-lifecycle';
import { useAnnotationReferencePresence } from '../../../src/renderer/src/features/chat/annotations/use-annotation-reference-presence';
import { ChatInputComposer } from '../../../src/renderer/src/features/chat/components/chat-input-composer';
import { useChatUiStore } from '../../../src/renderer/src/chat-dock/chat-ui-store';
import {
  CodeFileViewer,
  type CodeFileLineSelection,
} from '../../../src/renderer/src/features/files/components/CodeFileViewer';
import { ScratchpadAttachment } from '../../../src/renderer/src/features/chat/scratchpad/scratchpad-attachment';
import { GitDiffView } from '../../../src/renderer/src/features/git/components/GitDiffView';
import { WorkspaceFilePanel } from '../../../src/renderer/src/features/files/components/WorkspaceFilesPanel';
import { PlanPanel } from '../../../src/renderer/src/features/chat/components/plan-panel';
import {
  chatStreamKey,
  useChatStreamStore,
} from '../../../src/renderer/src/features/chat/state/chat-stream-store';
import { Button } from '../../../src/renderer/src/ui/button';
import { setAppearanceMode } from '../../../src/renderer/src/lib/theme/store';
import { SpaceProvider } from '../../../src/renderer/src/providers/space-provider';
import { ConversationSurfaceVisibility } from '../../../src/renderer/src/chat-dock/conversation-visibility';
import type { SpacesSnapshot } from '../../../src/shared/space-types';

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
const paneId = 'annotation-test-pane';
const workspaceId = 'workspace_test1234';
const chatId = 'chat_test12345678';
const spaces: SpacesSnapshot = {
  activeSpaceId: 'space_local',
  spaces: [{
    id: 'space_local', name: 'This Mac', icon: 'monitor', color: '#66c2e9',
    kind: 'local', isActive: true, status: 'idle', connected: false,
    runtimeUrl: null, runtimeTransportToken: null, generation: 0, hostId: null,
    workspaceIds: [workspaceId], lastActiveWorkspaceId: workspaceId,
    error: null, failure: null, connection: null,
  }],
};
const restoredChat: ChatSummary = {
  chat_id: 'chat_restore12345678',
  workspace_id: null,
  status: 'idle',
  is_pinned: false,
  metadata: {},
  extra: {},
  model: null,
  composer_preferences: { mode: null, llm_id: null, extra_tool_server_ids: [] },
  tool_count: 0,
  local_tools: [],
  warnings: [],
};
const markdown =
  '# File instructions\n\nReview the **rendered Markdown** passage.\n';
const staged = new Map<string, ComposerScratchReference>();
const errors: string[] = [];
const runtimePresence: boolean[] = [];
const gitActions: Array<{ operation: string; body: unknown }> = [];
const patch = [
  'diff --git a/answer.ts b/answer.ts',
  '--- a/answer.ts',
  '+++ b/answer.ts',
  '@@ -1,2 +1,2 @@',
  ' const one = 1;',
  '-const two = 2;',
  '+const two = 3;',
  '',
].join('\n');
// Model the Runtime boundary while the production diff handles file actions,
// selection, snapshot creation, and inline annotation rendering.
window.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (request.method === 'POST' && url.pathname.startsWith(`/api/workspaces/${workspaceId}/git/`)) {
    gitActions.push({ operation: url.pathname.split('/').at(-1)!, body: await request.json() });
    return new Response(null, { status: 204 });
  }
  if (request.method === 'GET' && url.pathname === `/api/workspaces/${workspaceId}/git/file-patch`) {
    return Response.json({ patch, binary: false, tooLarge: false });
  }
  if (request.method === 'GET' && url.pathname === '/api/workspaces') {
    return Response.json([]);
  }
  throw new Error(`Unexpected annotation Runtime request: ${request.method} ${url.pathname}`);
};
(window as unknown as { annotationHostMessage: (message: unknown) => void }).annotationHostMessage({
  type: 'statePatch',
  patch: { workspaceRuntimeUrls: { [workspaceId]: 'http://annotation.test' } },
});
Object.assign(window, {
  electronAPI: {
    listSpaces: async () => spaces,
    onSpacesChanged: () => () => {},
    listLocalWorkspaces: async () => [],
    listRemoteWorkspaces: async () => [],
    fsPreviewFile: async ({ path }: { path: string }) => {
      const content = path === 'answer.ts' ? 'const one = 1;\nconst two = 3;\n' : markdown;
      return {
        path,
        kind: path === 'answer.ts' ? 'text' : 'markdown',
        content,
        revision: 'd'.repeat(64),
        sizeBytes: new TextEncoder().encode(content).byteLength,
      };
    },
  },
});
useChatStreamStore.setState({
  messageArraysByChatId: {
    [chatStreamKey(workspaceId, chatId)]: [
      {
        id: 'plan_rendered12345678',
        messageId: 'plan_persisted12345678',
        role: 'plan',
        content: '# Verification plan\n\nPlan **verification** step.\n',
        contentParts: [],
      },
    ],
  },
});
let rejectNextStage = false;
window.addEventListener('error', (event) => errors.push(event.message));
window.addEventListener('unhandledrejection', (event) =>
  errors.push(String(event.reason)),
);

async function stage(
  request: ComposerAnnotationRequest,
): Promise<ComposerScratchReference> {
  if (rejectNextStage) {
    rejectNextStage = false;
    throw new Error('Controlled staging failure');
  }
  const key = JSON.stringify(request);
  const existing = staged.get(key);
  if (existing) return existing;
  const refId = `ref_test${String(staged.size).padStart(8, '0')}`;
  const reference: ComposerScratchReference = {
    draftId: 'draft_test12345678',
    ref: {
      type: 'scratch_ref',
      scratchType: 'annotation',
      providerId: 'annotation',
      refId,
      token: `scratch:annotation:${refId}`,
      displayName: 'Comment on message',
      target: {
        kind: 'local_content',
        contentId: `sha256:${'a'.repeat(64)}`,
        mediaType: 'text/markdown',
        sizeBytes: 100,
        sha256: 'a'.repeat(64),
      },
      annotation: {
        target: request.target,
        comment: request.comment,
        quotePreview: request.quotedText,
        quoteSha256: 'b'.repeat(64),
      },
    },
  };
  staged.set(key, reference);
  return reference;
}

function SourceFile() {
  const [selection, setSelection] = useState<CodeFileLineSelection | null>(
    null,
  );
  const [annotations, setAnnotations] = useState<
    Array<RetainedAnnotation & CodeFileLineSelection>
  >([]);
  const content = 'const answer = 42;\nexport default answer;\n';
  useEffect(
    () =>
      subscribeAnnotationLifecycle((event) => {
        setAnnotations((records) =>
          applyAnnotationLifecycleEvent(records, event),
        );
      }),
    [],
  );
  const draft = selection
    ? {
        target: {
          kind: 'file' as const,
          path: 'answer.ts',
          revision: 'c'.repeat(64),
          startLine: selection.start,
          endLine: selection.end,
        },
        quotedText: content
          .split('\n')
          .slice(selection.start - 1, selection.end)
          .join('\n'),
      }
    : null;
  return (
    <section id="source-view" style={{ height: 260 }}>
      <CodeFileViewer
        path="answer.ts"
        initialContent={content}
        onChange={() => {}}
        onLineSelectionEnd={setSelection}
        onLineCommentRequest={(line) =>
          setSelection({ start: line, end: line })
        }
        inlineAnnotation={
          selection && draft
            ? {
                ...selection,
                content: (
                  <AnnotationInlineComposer
                    paneId={paneId}
                    draft={draft}
                    onCancel={() => setSelection(null)}
                    onSubmitted={({ reference, comment }) => {
                      setAnnotations((records) =>
                        retainAnnotationReference(records, {
                          ...selection,
                          reference,
                          comment,
                          draft,
                          present: true,
                        }),
                      );
                      setSelection(null);
                    }}
                  />
                ),
              }
            : null
        }
        annotationHighlights={annotations
          .filter((annotation) => annotation.present)
          .map((annotation) => ({
            key: annotation.reference.ref.refId,
            start: annotation.start,
            end: annotation.end,
            content: (
              <AnnotationHighlightMarker
                paneId={paneId}
                annotation={annotation}
              />
            ),
          }))}
      />
    </section>
  );
}

function App() {
  const editor = useRef<ComposerEditorHandle>(null);
  const [references, setReferences] = useState<ComposerScratchReference[]>([]);
  const [restoredComposerVersion, setRestoredComposerVersion] = useState(0);
  const [restoredComposerVisible, setRestoredComposerVisible] = useState(true);
  useAnnotationReferencePresence(references);
  useEffect(() => {
    registerComposerAnnotationHandler(paneId, {
      async add(request) {
        const reference = await stage(request);
        editor.current!.insertScratchRef(reference);
        return reference;
      },
      async edit(current, request) {
        const replacement = await stage(request);
        if (!editor.current!.replaceScratchRef(current, replacement))
          throw new Error('Reference no longer present');
        publishAnnotationReferenceReplacement(current, replacement);
        return replacement;
      },
    });
    (window as any).annotationHarness = {
      setRestoredComposerVisible,
      setTheme: (mode: 'light' | 'dark') => {
        setAppearanceMode(mode);
      },
      state: () => ({
        errors,
        runtimePresence,
        gitActions,
        refs: editor.current!.getScratchRefs(),
      }),
      rejectNextStage: () => {
        rejectNextStage = true;
      },
      clearComposer: () => editor.current!.clear({ preserveScratchRefs: true }),
      mountRestoredComposer: () => {
        useChatUiStore.getState().setComposerDraft(
          null,
          restoredChat.chat_id,
          editor.current!.getSerializedDraft(),
        );
        setRestoredComposerVersion((version) => version + 1);
      },
    };
    return () => registerComposerAnnotationHandler(paneId, null);
  }, []);
  return (
    <QueryClientProvider client={queryClient}>
      <SpaceProvider>
      <main className="flex flex-col gap-8">
        <MessageAnnotationSelection
          paneId={paneId}
          target={{
            kind: 'message',
            chatId: 'chat_test12345678',
            messageId: 'message_test12345678',
            role: 'assistant',
          }}
        >
          <p>
            <span id="first-selection">The first selected passage.</span>
          </p>
          <p>
            <span id="second-selection">The second selected passage.</span>
          </p>
        </MessageAnnotationSelection>
        <div className="flex flex-col gap-3">
          <div role="list" className="flex flex-wrap gap-2">
            {references.map((reference) => (
              <ScratchpadAttachment
                key={reference.ref.refId}
                reference={reference.ref}
                actions={
                  <Button
                    size="xs"
                    variant="ghost"
                    data-remove-ref={reference.ref.refId}
                    onClick={() => editor.current!.removeScratchRef(reference)}
                  >
                    Remove
                  </Button>
                }
              />
            ))}
          </div>
          <ComposerEditor
            ref={editor}
            placeholder="Message"
            skills={[]}
            workspaceId={null}
            onSubmit={() => false}
            updatePreferences={() => {}}
            onScratchRefsChange={setReferences}
            onScratchRefPresenceChange={({ present }) =>
              runtimePresence.push(present)
            }
          />
        </div>
        <SourceFile />
        <section id="diff-view" style={{ height: 260 }}>
          <GitDiffView
            workspaceId="workspace_test1234"
            paneId={paneId}
            selectedFile={{ path: 'answer.ts', status: 'M', unstaged: true, area: 'unstaged' }}
            comparisonRef="HEAD"
            options={{
              layout: 'split',
              wrap: true,
              fullContext: false,
              lineDiffType: 'word-alt',
            }}
          />
        </section>
        <section id="plan-view" style={{ height: 260 }}>
          <PlanPanel
            workspaceId={workspaceId}
            chatId={chatId}
            paneId={paneId}
          />
        </section>
        <section id="markdown-view" style={{ height: 260 }}>
          <WorkspaceFilePanel
            workspaceId={workspaceId}
            paneId={paneId}
            path="instructions.md"
            fileTree={null}
            showFileTree={false}
            onToggleFileTree={() => {}}
          />
        </section>
        {restoredComposerVersion > 0 && (
          <section id="restored-composer" data-restore-version={restoredComposerVersion} hidden={!restoredComposerVisible}>
            <ConversationSurfaceVisibility visible={restoredComposerVisible}>
            <ChatInputComposer
              key={restoredComposerVersion}
              chat={restoredChat}
              runtimeUrlOverride=""
              onSubmit={async () => false}
              onStop={() => {}}
              isBusy={false}
              resolved={null}
              llms={[]}
              onRefreshLlms={() => {}}
              isRefreshingLlms={false}
              mcpServers={[]}
            />
            </ConversationSurfaceVisibility>
          </section>
        )}
      </main>
      <Toaster />
      </SpaceProvider>
    </QueryClientProvider>
  );
}

void i18next
  .use(initReactI18next)
  .init({
    lng: 'en',
    fallbackLng: 'en',
    resources: { en: { chat: translations } },
    interpolation: { escapeValue: false },
  })
  .then(() => createRoot(document.getElementById('root')!).render(<App />));
