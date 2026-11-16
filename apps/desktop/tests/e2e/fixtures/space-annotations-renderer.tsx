import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Toaster } from 'sonner';
import i18n from '../../../src/renderer/src/lib/i18n';
import { ConversationSurfaceVisibility } from '../../../src/renderer/src/chat-dock/conversation-visibility';
import { registerComposerAnnotationHandler, type ComposerAnnotationRequest } from '../../../src/renderer/src/chat-dock/dock-actions';
import { AnnotationAction, AnnotationHighlightMarker, MessageAnnotationSelection, type AnnotationDraft } from '../../../src/renderer/src/features/chat/components/annotation-composer-popover';
import { ScratchpadAttachment } from '../../../src/renderer/src/features/chat/scratchpad/scratchpad-attachment';
import { AttachmentGroup } from '../../../src/renderer/src/ui/attachment';
import type { ComposerScratchReference } from '../../../src/renderer/src/features/chat/composer/nodes/ComposerScratchRefNode';
import '../../../src/renderer/src/globals.css';

const target = { kind: 'message' as const, chatId: 'chat_test12345678', messageId: 'message_test12345678', role: 'assistant' as const };
const requests: Array<{ paneId: string; request: ComposerAnnotationRequest }> = [];
let holdStage = false;
let holdPreparation = false;
const stages: Array<(success: boolean) => void> = [];
const preparations: Array<(success: boolean) => void> = [];
function reference(comment: string): ComposerScratchReference {
  return { draftId: 'draft_test12345678', ref: {
    type: 'scratch_ref', scratchType: 'annotation', providerId: 'annotation', refId: 'ref_test12345678',
    token: 'scratch:annotation:ref_test12345678', displayName: 'Comment on message',
    target: { kind: 'local_content', contentId: `sha256:${'a'.repeat(64)}`, mediaType: 'text/markdown', sizeBytes: 30, sha256: 'a'.repeat(64) },
    annotation: { target, comment, quotePreview: 'Selected passage', quoteSha256: 'b'.repeat(64) },
  } };
}
async function prepare(): Promise<AnnotationDraft> {
  if (holdPreparation) await new Promise<void>((resolve, reject) => preparations.push(success => success ? resolve() : reject(new Error('Preparation failed'))));
  return { target, quotedText: 'Selected passage' };
}
function Pane({ id, visible }: { id: string; visible: boolean }) {
  useEffect(() => {
    const stage = async (request: ComposerAnnotationRequest) => {
      requests.push({ paneId: id, request });
      if (holdStage) await new Promise<void>((resolve, reject) => stages.push(success => success ? resolve() : reject(new Error('Staging failed'))));
      return reference(request.comment);
    };
    registerComposerAnnotationHandler(id, { add: stage, edit: (_old, request) => stage(request) });
    return () => registerComposerAnnotationHandler(id, null);
  }, [id]);
  return <section data-pane={id} hidden={!visible} className="p-8">
    <ConversationSurfaceVisibility visible={visible}>
      <AttachmentGroup>
        <ScratchpadAttachment reference={reference(`Retained ${id} attachment comment`).ref} showAnnotationPreview />
      </AttachmentGroup>
      <AnnotationAction paneId={id} prepareDraft={prepare}><button type="button" data-whole>Annotate {id}</button></AnnotationAction>
      <AnnotationHighlightMarker paneId={id} annotation={{ reference: reference('Original comment'), comment: 'Original comment', present: true, draft: { target, quotedText: 'Selected passage' } }} />
      <MessageAnnotationSelection paneId={id} target={target}><p data-selection-text>Selected passage in {id}</p></MessageAnnotationSelection>
      <textarea aria-label={`Chat draft ${id}`} defaultValue={`Keep ${id} chat`} />
    </ConversationSurfaceVisibility>
  </section>;
}
function App() {
  const [visible, setVisible] = useState(true);
  const [generation, setGeneration] = useState(0);
  Object.assign(window, { annotationSpaces: {
    visible: setVisible, replace: () => setGeneration(value => value + 1), requests,
    holdStage: () => { holdStage = true; }, stageCount: () => stages.length,
    releaseStages: (success: boolean) => { holdStage = false; stages.splice(0).forEach(release => release(success)); },
    holdPreparation: () => { holdPreparation = true; }, preparationCount: () => preparations.length,
    releasePreparation: (success: boolean) => { holdPreparation = false; preparations.splice(0).forEach(release => release(success)); },
  } });
  return <main className="min-h-screen bg-background text-foreground"><Pane key={`first:${generation}`} id="first" visible={visible} /><Pane id="second" visible={!visible} /><Toaster /></main>;
}
void i18n.changeLanguage('en').then(() => createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>));
