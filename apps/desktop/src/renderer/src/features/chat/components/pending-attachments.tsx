import React, { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ScratchpadController, type ScratchRefPart } from 'cairnly-runtime-bindings/scratchpad';
import type { QueuedPrompt } from 'cairnly-runtime-bindings/types';
import { AttachmentGroup } from '@/ui/attachment';
import { removeStructuredScratchTokens } from '../scratchpad/reference-rendering';
import { ScratchpadAttachment } from '../scratchpad/scratchpad-attachment';
import { useScratchpadImagePreview } from '../scratchpad/use-scratchpad-image-preview';

export type PendingScratchRefs = NonNullable<QueuedPrompt['scratch_refs']>;

/** A pending prompt without the inline attachment tokens its chips stand for. */
export function pendingPromptText(prompt: string, refs: PendingScratchRefs | undefined): string {
  if (!refs?.length) return prompt;
  return removeStructuredScratchTokens(
    prompt,
    refs.map((ref) => ({ token: `scratch:${ref.scratch_type}:${ref.ref_id}` as const })),
  ).trim();
}

/** Where a pending prompt's draft lives: the chat's Runtime and workspace. */
export type PendingDraftScope = { runtimeUrl: string | null; workspaceId: string | null };

/** The draft a queued or steered prompt was written in; its items name the attachments. */
function usePendingDraft(draftId: string | null | undefined, { runtimeUrl, workspaceId }: PendingDraftScope) {
  const apiBase = (runtimeUrl ?? '').replace(/\/+$/, '');
  // Its own controller: hydrating must never replace the composer's draft.
  const controller = useMemo(
    () => (apiBase && workspaceId ? new ScratchpadController(apiBase, workspaceId) : null),
    [apiBase, workspaceId],
  );
  const draft = useQuery({
    queryKey: ['pending-scratch-draft', apiBase, workspaceId, draftId],
    queryFn: () => controller!.hydrateDraft(draftId!),
    enabled: Boolean(controller && draftId),
    // A queued prompt's attachments no longer change.
    staleTime: Infinity,
    retry: false,
  });
  return { controller, draft: draft.data ?? null };
}

function PendingAttachment({
  reference,
  draftId,
  controller,
}: {
  reference: ScratchRefPart;
  draftId: string;
  controller: ScratchpadController | null;
}) {
  const loadImage = useCallback(
    (signal: AbortSignal) => controller!.loadDraftImage(draftId, reference.refId, signal),
    [controller, draftId, reference.refId],
  );
  const thumbnailSrc = useScratchpadImagePreview(reference, controller ? loadImage : null);
  return <ScratchpadAttachment reference={reference} size="xs" className="max-w-52" thumbnailSrc={thumbnailSrc} />;
}

/**
 * The attachments of a message that has not been sent yet, as the chips its
 * sent bubble will carry. Until the draft loads, or if it is gone, the count.
 */
export function PendingAttachments({
  draftId,
  refs,
  scope,
}: {
  draftId?: string | null;
  refs: PendingScratchRefs;
  scope: PendingDraftScope;
}) {
  const { t } = useTranslation('chat');
  const { controller, draft } = usePendingDraft(draftId, scope);
  const references = draft
    ? refs.flatMap((ref) => (draft.items[ref.ref_id] ? [draft.items[ref.ref_id]] : []))
    : [];
  if (!references.length || !draftId) {
    return (
      <span data-pending-attachments className="text-xs text-muted-foreground">
        +{refs.length} {t('scratchpad')}
      </span>
    );
  }
  return (
    <AttachmentGroup
      className="max-w-full pb-0 opacity-75"
      role="list"
      aria-label={t('scratchpad')}
      data-pending-attachments
    >
      {references.map((reference) => (
        <PendingAttachment key={reference.token} reference={reference} draftId={draftId} controller={controller} />
      ))}
    </AttachmentGroup>
  );
}
