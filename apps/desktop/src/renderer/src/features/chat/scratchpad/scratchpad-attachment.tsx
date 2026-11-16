import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ScratchRefPart } from 'zod-runtime-bindings/scratchpad';

import { cn } from '@/lib/utils';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import {
  Attachment,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
  type AttachmentState,
} from '@/ui/attachment';
import { Popover, PopoverContent, PopoverTrigger } from '@/ui/popover';
import { useVisibleOverlay } from '@/ui/overlay-visibility';
import { ScratchTypeIcon } from './scratchpad-icons';
import { formatBytes } from '@/lib/format-bytes';

function AnnotationCommentPreview({ comment, displayName }: { comment: string; displayName: string }) {
  const { t } = useTranslation('chat');
  const visible = useConversationVisible();
  const popover = useVisibleOverlay({});

  return (
    <Popover {...popover}>
      <AttachmentTrigger
        render={
          <PopoverTrigger
            data-annotation-chip-trigger
            aria-label={`${t('annotation_view_comment')}: ${displayName}`}
          />
        }
      />
      {/* Discard a closing portal when its pane hides; an interrupted exit
          must not become visible again on a rapid return to this Space. */}
      {visible && <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        collisionPadding={12}
        className="ph-no-capture w-72 max-w-[calc(100vw-2rem)] max-h-[min(14rem,var(--available-height))] overflow-y-auto p-3"
        aria-label={t('annotation_view_comment')}
        data-annotation-chip-preview
      >
        <p className="whitespace-pre-wrap wrap-break-word text-sm">{comment}</p>
      </PopoverContent>}
    </Popover>
  );
}

function scratchAttachmentDescription(reference: ScratchRefPart): string {
  if (reference.scratchType === 'folder') return 'Local folder';
  if (reference.scratchType === 'conversation') return 'Previous conversation';
  if (reference.scratchType === 'annotation') {
    const target = reference.annotation?.target;
    if (target?.kind === 'file') return `Comment on ${target.path}`;
    if (target?.kind === 'diff') return `Comment on ${target.path} diff`;
    // The runtime names the artifact's file in the display name.
    if (target?.kind === 'artifact') return reference.displayName;
    if (target?.kind === 'message' && target.role === 'plan') return 'Comment on plan';
    return 'Comment on message';
  }
  if (reference.target.kind === 'local_content') {
    const label = reference.scratchType === 'paste'
      ? 'Pasted text'
      : reference.target.mediaType || 'File';
    return `${label} · ${formatBytes(reference.target.sizeBytes)}`;
  }
  return '';
}

export function ScratchpadAttachment({
  reference,
  state = 'done',
  size = 'xs',
  description = scratchAttachmentDescription(reference),
  thumbnailSrc,
  actions,
  onOpen,
  showAnnotationPreview = false,
  className,
}: {
  reference: ScratchRefPart;
  state?: AttachmentState;
  size?: 'default' | 'sm' | 'xs';
  description?: string;
  thumbnailSrc?: string | null;
  actions?: ReactNode;
  onOpen?: () => void;
  /** Composer-only comment preview; annotations never open a file viewer. */
  showAnnotationPreview?: boolean;
  className?: string;
}) {
  const compact = size === 'xs' && state === 'done';
  const previewComment = showAnnotationPreview && reference.scratchType === 'annotation'
    ? reference.annotation?.comment
    : undefined;
  const [failedThumbnailSrc, setFailedThumbnailSrc] = useState<string | null>(null);
  const visibleThumbnailSrc = thumbnailSrc && thumbnailSrc !== failedThumbnailSrc
    ? thumbnailSrc
    : null;

  return (
    <Attachment
      state={state}
      size={size}
      className={className}
      title={[reference.displayName, description, previewComment ? undefined : reference.annotation?.comment].filter(Boolean).join('\n')}
      role="listitem"
    >
      <AttachmentMedia variant={visibleThumbnailSrc ? 'thumbnail' : 'icon'}>
        {visibleThumbnailSrc ? (
          <img
            src={visibleThumbnailSrc}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setFailedThumbnailSrc(visibleThumbnailSrc)}
          />
        ) : (
          <ScratchTypeIcon scratchType={reference.scratchType} aria-hidden />
        )}
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>{reference.displayName}</AttachmentTitle>
        {description && (
          <AttachmentDescription className={cn('flex items-center gap-1', compact && 'sr-only')}>
            <span className="truncate">{description}</span>
          </AttachmentDescription>
        )}
      </AttachmentContent>
      {actions}
      {previewComment && (
        <AnnotationCommentPreview comment={previewComment} displayName={reference.displayName} />
      )}
      {onOpen && reference.scratchType !== 'annotation' && (
        <AttachmentTrigger
          onClick={onOpen}
          aria-label={`Open ${reference.displayName}`}
        />
      )}
    </Attachment>
  );
}

export { formatBytes, scratchAttachmentDescription };
