import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PaperclipIcon } from 'lucide-react';
import { ScratchpadController } from 'cairnly-runtime-bindings/scratchpad';

import { Separator } from '@/ui/separator';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import type { WorkspaceFilePreviewResult } from '@/lib/rpc';
import { FileContentViewer } from '@/features/files/components/FileContentViewer';
import { formatBytes } from './scratchpad-attachment';

type AttachmentViewerKind = Extract<
  WorkspaceFilePreviewResult['kind'],
  'audio' | 'binary' | 'html' | 'image' | 'markdown' | 'pdf' | 'pptx' | 'spreadsheet' | 'text' | 'video'
>;

export const ATTACHMENT_TEXT_PREVIEW_MAX_BYTES = 256 * 1024;

const extension = (name: string): string => name.toLowerCase().match(/\.[^.]+$/)?.[0] ?? '';

export function attachmentViewerKind(name: string, mediaType: string): AttachmentViewerKind {
  const mime = mediaType.toLowerCase().split(';', 1)[0]?.trim() ?? '';
  const ext = extension(name);
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'application/pdf' || ext === '.pdf') return 'pdf';
  if (mime === 'text/markdown' || ext === '.md' || ext === '.markdown') return 'markdown';
  if (mime === 'text/html' || ext === '.html' || ext === '.htm') return 'html';
  if (mime.includes('presentationml') || ext === '.pptx') return 'pptx';
  if (
    mime.includes('spreadsheet')
    || mime.includes('excel')
    || mime === 'text/csv'
    || mime === 'text/tab-separated-values'
    || ['.csv', '.tsv', '.xlsx', '.xls', '.xlsm', '.xlsb', '.ods'].includes(ext)
  ) return 'spreadsheet';
  if (
    mime.startsWith('text/')
    || mime === 'application/json'
    || mime.endsWith('+json')
    || mime === 'application/xml'
    || mime.endsWith('+xml')
    || ['.json', '.yaml', '.yml', '.toml', '.js', '.mjs', '.ts', '.tsx', '.py', '.sh'].includes(ext)
  ) return 'text';
  return 'binary';
}

function attachmentPreview(
  displayName: string,
  mediaType: string,
  sizeBytes: number | undefined,
  content?: string,
): WorkspaceFilePreviewResult {
  const kind = attachmentViewerKind(displayName, mediaType);
  if (
    (kind === 'text' || kind === 'markdown')
    && typeof sizeBytes === 'number'
    && sizeBytes > ATTACHMENT_TEXT_PREVIEW_MAX_BYTES
  ) {
    return { path: displayName, kind: 'large', sizeBytes, truncated: true };
  }
  return {
    path: displayName,
    kind,
    sizeBytes,
    mime: mediaType,
    ...(content === undefined ? {} : { content }),
  };
}

/** Where the attachment's bytes are served, or null when they cannot be. */
function attachmentContentUrl(
  controller: ScratchpadController | null,
  draftId: string | undefined,
  chatId: string,
  refId: string,
): string | null {
  try {
    return draftId
      ? controller?.draftContentUrl(draftId, refId) ?? null
      : controller?.chatContentUrl(chatId, refId) ?? null;
  } catch {
    return null;
  }
}

export function ChatAttachmentPanel({
  workspaceId,
  chatId,
  draftId,
  refId,
  displayName,
  mediaType,
  sizeBytes,
}: {
  workspaceId: string;
  chatId: string;
  draftId?: string;
  refId: string;
  displayName: string;
  mediaType: string;
  sizeBytes?: number;
}) {
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const controller = useMemo(
    () => runtimeUrl ? new ScratchpadController(runtimeUrl, workspaceId) : null,
    [runtimeUrl, workspaceId],
  );
  const metadataPreview = useMemo(
    () => attachmentPreview(displayName, mediaType, sizeBytes),
    [displayName, mediaType, sizeBytes],
  );
  const needsText = metadataPreview.kind === 'text' || metadataPreview.kind === 'markdown';
  const textQuery = useQuery({
    queryKey: ['scratchpad-attachment-text', runtimeUrl, workspaceId, draftId ?? chatId, refId],
    queryFn: ({ signal }) => draftId
      ? controller!.loadDraftText(draftId, refId, ATTACHMENT_TEXT_PREVIEW_MAX_BYTES, signal)
      : controller!.loadChatText(chatId, refId, ATTACHMENT_TEXT_PREVIEW_MAX_BYTES, signal),
    enabled: needsText && Boolean(controller && (draftId || chatId) && refId),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const fileUrl = useMemo(
    () => attachmentContentUrl(controller, draftId, chatId, refId),
    [chatId, controller, draftId, refId],
  );

  let preview: WorkspaceFilePreviewResult | undefined = metadataPreview;
  if (!fileUrl) {
    preview = {
      path: displayName,
      kind: 'missing',
      sizeBytes,
      error: 'Attachment preview is unavailable.',
    };
  } else if (needsText && textQuery.isPending) {
    preview = undefined;
  } else if (needsText && textQuery.isError) {
    preview = {
      path: displayName,
      kind: 'missing',
      sizeBytes,
      error: textQuery.error instanceof Error ? textQuery.error.message : String(textQuery.error),
    };
  } else if (needsText && textQuery.data !== undefined) {
    preview = attachmentPreview(displayName, mediaType, sizeBytes, textQuery.data);
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <div className="flex h-10 shrink-0 items-center gap-2 px-3">
        <PaperclipIcon className="size-4 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{displayName}</span>
        {typeof sizeBytes === 'number' && (
          <span className="shrink-0 text-xs text-muted-foreground">{formatBytes(sizeBytes)}</span>
        )}
      </div>
      <Separator />
      <FileContentViewer
        workspaceId={workspaceId}
        path={displayName}
        cacheKey={fileUrl ?? undefined}
        preview={preview}
        isLoading={Boolean(fileUrl) && needsText && textQuery.isPending}
        fileUrl={fileUrl}
        documentUrl={fileUrl}
        htmlSandbox=""
      />
    </div>
  );
}
