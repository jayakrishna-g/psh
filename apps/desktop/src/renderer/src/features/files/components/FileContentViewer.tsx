import { memo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { EyeIcon, FileIcon } from 'lucide-react';

import { EmptyState } from '@/ui/empty-state';
import { Skeleton } from '@/ui/skeleton';
import type { WorkspaceFilePreviewResult } from '@/lib/rpc';
import { MarkdownResponse } from '@/features/chat/components/message-bubble/markdown-response';
import type { FileSaveController } from '../lib/file-save-coordinator';
import type { EditorDocument } from '../lib/editor-document';
import { Button } from '@/ui/button';
import {
  CodeFileViewer,
  type CodeFileInlineAnnotation,
  type CodeFileLineSelection,
} from './CodeFileViewer';
import { HtmlViewer } from './HtmlViewer';
import { PptxViewer } from './PptxViewer';
import { SpreadsheetViewer } from './SpreadsheetViewer';

export type FileContentViewerProps = {
  workspaceId: string;
  path: string | null;
  cacheKey?: string;
  document?: EditorDocument;
  location?: { line?: number; column?: number; requestId: string };
  error?: string;
  onRetry?: () => void;
  preview: WorkspaceFilePreviewResult | undefined;
  isLoading?: boolean;
  fileUrl?: string | null;
  documentUrl?: string | null;
  textContent?: string;
  showMarkdownSource?: boolean;
  lineWrap?: boolean;
  editorSession?: number;
  onTextChange?: (content: string) => void;
  onTextSave?: () => void;
  onLineSelectionEnd?: (selection: CodeFileLineSelection | null) => void;
  onLineCommentRequest?: (lineNumber: number) => void;
  inlineAnnotation?: CodeFileInlineAnnotation | null;
  annotationHighlights?: readonly CodeFileInlineAnnotation[];
  /** Workspace previews can wrap rendered Markdown in their annotation surface. */
  renderMarkdown?: (content: ReactNode) => ReactNode;
  onOpen?: () => void;
  onAttachImage?: (file: File) => boolean;
  spreadsheetEditable?: boolean;
  onSpreadsheetSaveControllerChange?: (controller: FileSaveController | null) => void;
  /** Attachments use an empty sandbox; workspace HTML keeps its existing capabilities. */
  htmlSandbox?: string;
};

/** Shared file body used by workspace files and immutable Scratchpad attachments. */
export const FileContentViewer = memo(function FileContentViewer({
  workspaceId,
  path,
  cacheKey,
  document,
  location,
  error,
  onRetry,
  preview,
  isLoading = false,
  fileUrl = null,
  documentUrl = null,
  textContent,
  showMarkdownSource = false,
  lineWrap = true,
  editorSession = 0,
  onTextChange,
  onTextSave,
  onLineSelectionEnd,
  onLineCommentRequest,
  inlineAnnotation,
  annotationHighlights,
  renderMarkdown,
  onOpen,
  onAttachImage,
  spreadsheetEditable = false,
  onSpreadsheetSaveControllerChange,
  htmlSandbox,
}: FileContentViewerProps) {
  const { t } = useTranslation('chat');
  const kind = preview?.kind;
  const isMarkdown = kind === 'markdown';
  const content = textContent ?? preview?.content ?? '';

  const scrollBody = (children: ReactNode): ReactNode => (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto bg-background">{children}</div>
  );
  const centered = (children: ReactNode): ReactNode => (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-background p-4">
      {children}
    </div>
  );

  if (!path) {
    return <EmptyState icon={FileIcon} title={t('select_file_to_preview')} />;
  }
  if (error && !preview) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center" role="alert">
        <p className="text-sm text-muted-foreground">{error}</p>
        <Button variant="outline" size="sm" onClick={onRetry}>{t('retry')}</Button>
      </div>
    );
  }
  if (isLoading && !preview) {
    return scrollBody(
      <div className="flex flex-col gap-2 p-4">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-4/5" />
      </div>,
    );
  }
  if (!preview) {
    return scrollBody(
      <div className="p-4 text-xs text-muted-foreground">{t('no_preview_available')}</div>,
    );
  }
  if (kind === 'text' || (isMarkdown && showMarkdownSource)) {
    return (
      <CodeFileViewer
        key={`${cacheKey ?? path}:${editorSession}`}
        path={path}
        cacheKey={cacheKey}
        workspaceId={workspaceId}
        document={document}
        location={location}
        initialContent={content}
        wrap={lineWrap}
        onChange={onTextChange}
        onSave={onTextSave}
        onLineSelectionEnd={onLineSelectionEnd}
        onLineCommentRequest={onLineCommentRequest}
        inlineAnnotation={inlineAnnotation}
        annotationHighlights={annotationHighlights}
      />
    );
  }
  if (isMarkdown) {
    const markdown = <MarkdownResponse>{content}</MarkdownResponse>;
    return scrollBody(
      <div className="mx-auto w-full max-w-3xl px-6 py-5 text-sm">
        {renderMarkdown ? renderMarkdown(markdown) : markdown}
      </div>,
    );
  }
  if (kind === 'image' && fileUrl) {
    return centered(
      <img
        src={fileUrl}
        alt={path}
        loading="lazy"
        decoding="async"
        className="max-h-full max-w-full object-contain"
      />,
    );
  }
  if (kind === 'pdf' && fileUrl) {
    return <iframe src={fileUrl} title={path} className="min-h-0 w-full flex-1 border-0 bg-background" />;
  }
  if (kind === 'html' && documentUrl) {
    return <HtmlViewer fileUrl={documentUrl} path={path} sandbox={htmlSandbox} />;
  }
  if (kind === 'pptx' && fileUrl) {
    return <PptxViewer fileUrl={fileUrl} path={path} onOpen={onOpen} onAttachImage={onAttachImage} />;
  }
  if (kind === 'spreadsheet' && fileUrl) {
    return (
      <SpreadsheetViewer
        key={`${path}:${editorSession}`}
        fileUrl={fileUrl}
        path={path}
        sizeBytes={preview.sizeBytes}
        workspaceId={workspaceId}
        editable={spreadsheetEditable}
        onSaveControllerChange={onSpreadsheetSaveControllerChange}
      />
    );
  }
  if (kind === 'video' && fileUrl) {
    return centered(<video src={fileUrl} controls className="max-h-full max-w-full" />);
  }
  if (kind === 'audio' && fileUrl) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center bg-background p-8">
        <audio src={fileUrl} controls className="w-full max-w-md" />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 bg-background p-8 text-center">
      <EyeIcon className="h-6 w-6 text-muted-foreground" />
      <p className="text-sm font-medium">
        {kind === 'large'
          ? t('preview_large_file')
          : kind === 'pptx'
            ? t('preview_pptx')
            : kind === 'directory'
              ? t('preview_directory')
              : kind === 'missing'
                ? t('preview_missing_file')
                : t('preview_binary_file')}
      </p>
      <p className="max-w-sm text-xs text-muted-foreground">
        {preview.error
          ?? (preview.sizeBytes
            ? t('file_preview_size_kb', { size: Math.round(preview.sizeBytes / 1024) })
            : t('file_preview_unavailable_text'))}
      </p>
    </div>
  );
});
