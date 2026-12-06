import React, { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  isScratchRefPart,
  ScratchpadController,
  type ScratchRefPart,
} from 'cairnly-runtime-bindings/scratchpad';
import { MarkdownResponse } from './markdown-response';
import { foldsUserMessage } from '@/features/chat/lib/user-message-fold';
import { ArtifactRequestChip } from '@/features/artifact/ArtifactIntentPill';
import { parseArtifactRequest } from '@/features/artifact/artifact-kinds';
import { AttachmentGroup } from '@/ui/attachment';
import { Button } from '@/ui/button';
import { cn } from '@/lib/utils';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { removeStructuredScratchTokens } from '../../scratchpad/reference-rendering';
import { ScratchpadAttachment } from '../../scratchpad/scratchpad-attachment';
import { useScratchpadImagePreview } from '../../scratchpad/use-scratchpad-image-preview';
import { useChatSession } from '../../providers/chat-session-context';
import {
  openChatAttachmentInPane,
  openFileInFilesPane,
  openUrlInBrowserPane,
} from '@/chat-dock/dock-actions';
import { toWorkspaceRelative } from './link-routing';

type UserMessageBodyProps = {
  content: string;
  contentParts?: Array<Record<string, unknown>>;
  runtimeUrl?: string;
  isEditingInline: boolean;
  inlineEditValue: string;
  onInlineEditChange: (value: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: () => void;
};

type MessageAttachmentContext = Pick<
  UserMessageBodyProps,
  'contentParts' | 'runtimeUrl'
> & {
  chatId?: string;
  workspaceId?: string;
};

function getUserScratchRefs(contentParts?: Array<Record<string, unknown>>): ScratchRefPart[] {
  return (contentParts ?? []).filter(isScratchRefPart);
}

function ScratchpadMessageAttachment({
  reference,
  controller,
  chatId,
  onOpen,
}: {
  reference: ScratchRefPart;
  controller: ScratchpadController | null;
  chatId?: string;
  onOpen?: () => void;
}) {
  const loadImage = useCallback(
    (signal: AbortSignal) => controller!.loadChatImage(chatId!, reference.refId, signal),
    [chatId, controller, reference.refId],
  );
  const thumbnailSrc = useScratchpadImagePreview(
    reference,
    controller && chatId ? loadImage : null,
  );

  return (
    <ScratchpadAttachment
      reference={reference}
      size="xs"
      className="max-w-52"
      thumbnailSrc={thumbnailSrc}
      onOpen={onOpen}
    />
  );
}

export const MessageAttachments = memo(function MessageAttachments({
  contentParts,
  runtimeUrl,
  chatId,
  workspaceId,
}: MessageAttachmentContext) {
  const { t } = useTranslation('chat');
  const session = useChatSession();
  const workspaceRuntimeUrl = useRuntimeUrlForWorkspace(workspaceId ?? null);
  const scratchRefs = getUserScratchRefs(contentParts);
  const apiBase = (runtimeUrl ?? workspaceRuntimeUrl ?? '').replace(/\/+$/, '');
  const scratchpadController = useMemo(
    () => apiBase && workspaceId ? new ScratchpadController(apiBase, workspaceId) : null,
    [apiBase, workspaceId],
  );
  const effectiveChatId = chatId ?? session?.chatId;
  const sessionPaneId = session?.paneId;
  const workspaceRoot = session?.workspaceRoot;
  const openReference = useCallback((reference: ScratchRefPart) => {
    const paneId = sessionPaneId;
    if (!paneId) return;
    if (reference.target.kind === 'local_content' && effectiveChatId) {
      openChatAttachmentInPane(paneId, {
        refId: reference.refId,
        displayName: reference.displayName,
        mediaType: reference.target.mediaType,
        sizeBytes: reference.target.sizeBytes,
      });
      return;
    }
    if (reference.target.kind === 'local_path') {
      const relativePath = toWorkspaceRelative(
        reference.target.canonicalPath,
        workspaceRoot ?? null,
      );
      if (relativePath) openFileInFilesPane(paneId, relativePath);
      return;
    }
    if (reference.target.kind === 'external' && reference.target.canonicalUrl) {
      openUrlInBrowserPane(paneId, reference.target.canonicalUrl);
    }
  }, [effectiveChatId, sessionPaneId, workspaceRoot]);

  const canOpenReference = useCallback((reference: ScratchRefPart): boolean => {
    if (!sessionPaneId) return false;
    if (reference.target.kind === 'local_content') return Boolean(effectiveChatId);
    if (reference.target.kind === 'local_path') {
      return Boolean(toWorkspaceRelative(
        reference.target.canonicalPath,
        workspaceRoot ?? null,
      ));
    }
    return Boolean(reference.target.canonicalUrl);
  }, [effectiveChatId, sessionPaneId, workspaceRoot]);

  if (scratchRefs.length === 0) return null;

  return (
    <AttachmentGroup
      className="max-w-full pb-0"
      role="list"
      aria-label={t('scratchpad')}
      data-message-attachments
    >
      {scratchRefs.map((reference) => (
        <ScratchpadMessageAttachment
          key={reference.token}
          reference={reference}
          controller={scratchpadController}
          chatId={effectiveChatId}
          onOpen={canOpenReference(reference) ? () => openReference(reference) : undefined}
        />
      ))}
    </AttachmentGroup>
  );
});

/**
 * A long message, folded as T3 Code folds it: 176px of it, fading out at the
 * foot, and "Show full message" under it; a short one shows as it is.
 */
function FoldableMessage({ children }: { children: ReactNode }) {
  const { t } = useTranslation('chat');
  const bodyRef = useRef<HTMLDivElement>(null);
  const [tall, setTall] = useState(false);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    // scrollHeight is the whole message even while it is clipped.
    const measure = () => setTall(foldsUserMessage(body.scrollHeight));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, []);
  const folded = tall && !expanded;
  return (
    <>
      <div
        ref={bodyRef}
        className={cn(
          'relative',
          folded && 'max-h-44 overflow-hidden mask-[linear-gradient(to_bottom,black_calc(100%-3rem),transparent)]',
        )}
        data-user-message-folded={folded || undefined}
      >
        {children}
      </div>
      {tall && (
        <div className="mt-1.5 flex">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="-ml-1 h-6 px-2 text-muted-foreground hover:text-foreground"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            data-user-message-fold-toggle
          >
            {t(expanded ? 'user_message_show_less' : 'user_message_show_full')}
          </Button>
        </div>
      )}
    </>
  );
}

export const UserMessageBody = memo(function UserMessageBody({
  content,
  contentParts,
  isEditingInline,
  inlineEditValue,
  onInlineEditChange,
  onCancelEdit,
  onSaveEdit,
}: UserMessageBodyProps) {
  const { t } = useTranslation('chat');
  const scratchRefs = getUserScratchRefs(contentParts);
  const visibleContent = removeStructuredScratchTokens(content, scratchRefs);
  // A chat started from an artifact opens with instructions for the agent;
  // show what was asked as a chip, then the user's own words.
  const artifactRequest = useMemo(() => parseArtifactRequest(visibleContent), [visibleContent]);

  if (!content && !isEditingInline) return null;

  if (!isEditingInline) {
    const text = artifactRequest ? artifactRequest.request : visibleContent;
    return (
      <div className="text-sm leading-relaxed">
        <FoldableMessage>
          {artifactRequest && <ArtifactRequestChip request={artifactRequest} className="mb-1.5" />}
          {text && <MarkdownResponse>{text}</MarkdownResponse>}
        </FoldableMessage>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-border bg-background/50 p-2">
      <textarea
        value={inlineEditValue}
        onChange={(e) => onInlineEditChange(e.target.value)}
        className="w-full min-h-20 resize-y rounded-md bg-transparent p-2 text-sm outline-hidden"
        autoFocus
      />
      <div className="mt-2 flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {t('edit_tip')}
        </p>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={onCancelEdit}>
            {t('cancel_edit')}
          </Button>
          <Button
            size="sm"
            disabled={!inlineEditValue.trim()}
            onClick={onSaveEdit}
          >
            {t('save_edit')}
          </Button>
        </div>
      </div>
    </div>
  );
});
