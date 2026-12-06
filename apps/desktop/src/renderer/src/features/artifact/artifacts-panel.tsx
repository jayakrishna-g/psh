/**
 * The Artifacts side panel: the artifacts made in this workspace (documents,
 * decks, posters, dashboards, pages, plans) rendered as they are on disk, with
 * a Share control that publishes one as a read-only link on Cairnly web. Each is
 * a file in the runtime data dir's `artifacts/` folder, so it outlives the
 * workspace; the Artifacts page lists all of them.
 *
 * The open artifact is a panel parameter (`artifactId`), so a chat card can
 * open the panel straight onto one (`openArtifactInPane`) and the selection
 * survives a layout restore. Without one, or when it is not in this workspace,
 * the panel lists the workspace's artifacts.
 *
 * In a chat pane the user can comment on parts of an artifact: Annotate lets
 * them pick elements in a running one, and text selections work in Markdown.
 * Each comment goes to the composer as an annotation on the artifact's file
 * (see `artifact-annotation.ts`).
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import {
  ChevronLeftIcon,
  CodeIcon,
  CopyIcon,
  DownloadIcon,
  EllipsisIcon,
  EyeIcon,
  LayersIcon,
  LoaderCircleIcon,
  Maximize2Icon,
  SquarePenIcon,
} from 'lucide-react';
import { fetchArtifactArchive } from 'cairnly-runtime-bindings/api';
import { inlineArtifactAssets, type ArtifactElementPick } from 'cairnly-runtime-bindings/artifact';
import type { ArtifactSummary } from 'cairnly-runtime-bindings/types';

import { fillComposer } from '@/chat-dock/dock-actions';
import { copyText } from '@/hooks/use-clipboard';
import { notify } from '@/features/notifications/notification-toast';
import { useTimestampCopy } from '@/hooks/use-timestamp-copy';
import { formatTimestamp } from '@/lib/date';
import { downloadBlob } from '@/lib/download';
import { sha256Text } from '@/features/chat/annotations/annotation-utils';
import {
  AnnotationAnchoredComposer,
  AnnotationTextSelection,
  type AnnotationVirtualAnchor,
} from '@/features/chat/components/annotation-composer-popover';
import { MarkdownResponse } from '@/features/chat/components/message-bubble/markdown-response';
import { CodeFileViewer } from '@/features/files/components/CodeFileViewer';
import { useRuntimeUrl, useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/ui/dropdown-menu';
import { EmptyState } from '@/ui/empty-state';
import { IconButton } from '@/ui/icon-button';
import { elementAnnotationDraft, markdownAnnotationDraft, type ArtifactAnnotationDraft } from './artifact-annotation';
import { ArtifactKindIcon, ArtifactKindTile } from './ArtifactKindIcon';
import { ARTIFACT_KIND_LABEL_KEYS } from './artifact-icons';
import { artifactFileType, artifactLook } from './artifact-kinds';
import { useArtifactInProgress } from './artifact-in-progress';
import { useArtifact, useArtifactAssets, useArtifacts } from './artifact-queries';
import {
  ArtifactBuildingState,
  ArtifactStage,
  renderErrorText,
  useArtifactNoun,
  type ArtifactRenderError,
} from './artifact-view-states';
import { useArtifactChatsAvailable } from './artifact-availability';
import { startArtifactChat } from './open-artifact-in-chat';
import { ShareArtifactButton } from './share-artifact-button';

type ArtifactsPanelProps = {
  paneId?: string;
  workspaceId: string;
  artifactId?: string | null;
  onSelect: (artifactId: string | null) => void;
};

export function ArtifactsPanel({ paneId, workspaceId, artifactId, onSelect }: ArtifactsPanelProps) {
  const { t } = useTranslation('chat');
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const artifacts = useArtifacts(runtimeUrl, workspaceId);
  const list = artifacts.data ?? [];

  if (artifacts.isLoading) {
    return (
      <p className="flex items-center gap-1.5 p-3 text-xs text-muted-foreground">
        <LoaderCircleIcon className="h-3.5 w-3.5 animate-spin" />
        {t('artifacts_loading')}
      </p>
    );
  }

  const selected = artifactId ? list.find((artifact) => artifact.artifact_id === artifactId) : undefined;
  if (selected) {
    return (
      <ArtifactView
        key={selected.artifact_id}
        paneId={paneId}
        runtimeUrl={runtimeUrl}
        summary={selected}
        onBack={() => onSelect(null)}
      />
    );
  }

  if (list.length === 0) {
    return <EmptyState icon={LayersIcon} title={t('artifacts_empty_title')} description={t('artifacts_empty_description')} />;
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="workbench-content-header">
        <span className="truncate text-sm font-medium">{t('artifacts_panel')}</span>
        <span className="text-xs text-muted-foreground">{list.length}</span>
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {list.map((artifact) => (
          <li key={artifact.artifact_id}>
            <ArtifactRow artifact={artifact} onOpen={() => onSelect(artifact.artifact_id)} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function ArtifactRow({ artifact, onOpen }: { artifact: ArtifactSummary; onOpen: () => void }) {
  const { t } = useTranslation('chat');
  const timestampCopy = useTimestampCopy();
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-2.5 rounded-md px-2 py-2 text-left hover:bg-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
    >
      <ArtifactKindTile kind={artifactLook(artifact.kind, artifact.report)} size="md" muted={!artifact.exists} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{artifact.title}</span>
        <span className="block truncate text-xs text-muted-foreground">
          {t(ARTIFACT_KIND_LABEL_KEYS[artifactLook(artifact.kind, artifact.report)])}
          {' · '}
          {artifact.exists ? formatTimestamp(artifact.updated_at, timestampCopy) : t('artifact_file_missing')}
        </span>
      </span>
    </button>
  );
}

type ArtifactViewProps = {
  /** The runtime holding the artifact. */
  runtimeUrl: string | null;
  summary: ArtifactSummary;
  /** The chat pane hosting the view; enables comments (they go to its composer). */
  paneId?: string;
  /** Back to the workspace's list (the panel); omitted on the full-page viewer. */
  onBack?: () => void;
  /** `page`: the full-page viewer, where documents read in a centred column. */
  layout?: 'panel' | 'page';
  /**
   * The full-page viewer's header, given the view's own tools to place in it,
   * so the page has one bar; the panel draws its own.
   */
  renderHeader?: (tools: ReactNode) => ReactNode;
};

type ElementComment = { draft: ArtifactAnnotationDraft; anchor: AnnotationVirtualAnchor };

/**
 * One artifact under one bar (its title and tools: source, copy, download,
 * annotate, share), rendered: a code artifact live (`ArtifactStage`), a
 * Markdown one as Markdown.
 */
export function ArtifactView({ runtimeUrl, summary, paneId, onBack, layout = 'panel', renderHeader }: ArtifactViewProps) {
  const navigate = useNavigate();
  // The full-page viewer reads the local runtime; an SSH workspace's artifacts stay in its panel.
  const localRuntimeUrl = useRuntimeUrl();
  const onLocalRuntime = runtimeUrl !== null && runtimeUrl === localRuntimeUrl;
  const artifactChats = useArtifactChatsAvailable();
  const { t } = useTranslation('chat');
  const [showSource, setShowSource] = useState(false);
  const [annotating, setAnnotating] = useState(false);
  const [elementComment, setElementComment] = useState<ElementComment | null>(null);
  const detail = useArtifact(runtimeUrl, summary.exists ? summary.artifact_id : null);
  const artifact = detail.data;
  const { assets, loading: assetsLoading } = useArtifactAssets(
    runtimeUrl,
    summary.exists ? summary.artifact_id : null,
    summary.asset_count,
  );
  const fileType = artifactFileType(summary.kind);
  // How it is shown (an html report is a document); it still runs as its kind.
  const look = artifactLook(summary.kind, summary.report);
  const building = useArtifactInProgress(summary.path);
  const noun = useArtifactNoun(look);
  // Code kinds run in the sandbox (`ArtifactStage`); Markdown kinds render as
  // Markdown. Pages are always annotatable, so Annotate never reloads one.
  const runnable = fileType.language !== null;
  const fileName = summary.path.split(/[\\/]/).pop() || summary.path;
  const folderName = summary.path.split(/[\\/]/).at(-2) || fileName;
  const canAnnotate = Boolean(paneId && artifact);
  const annotateElements = canAnnotate && runnable && !showSource;
  const annotateActive = annotating && annotateElements;

  const commentOnPick = useCallback(
    async (pick: ArtifactElementPick, frame: HTMLIFrameElement) => {
      if (!artifact) return;
      const revision = `sha256:${await sha256Text(artifact.content)}`;
      const draft = elementAnnotationDraft({
        artifactId: artifact.artifact_id,
        fileName,
        kind: artifact.kind,
        content: artifact.content,
        revision,
        pick,
      });
      setElementComment({ draft, anchor: frameElementAnchor(frame, pick.rect) });
    },
    [artifact, fileName],
  );

  const prepareTextComment = useCallback(
    async ({ text }: { text: string }) => {
      const content = artifact?.content ?? '';
      const revision = `sha256:${await sha256Text(content)}`;
      return markdownAnnotationDraft({ artifactId: summary.artifact_id, content, revision, selectedText: text });
    },
    [artifact?.content, summary.artifact_id],
  );

  // Escape leaves annotate mode, unless an open comment took it first.
  useEffect(() => {
    if (!annotateActive) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) setAnnotating(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [annotateActive]);

  // In a chat, the fix is asked in that chat's composer, to read and send;
  // elsewhere a new chat changes the artifact in place.
  const askToFix = (error: ArtifactRenderError) => {
    const text = renderErrorText(error);
    if (paneId && fillComposer(paneId, t('artifact_fix_prompt', { kind: noun, title: summary.title, file: fileName, error: text }))) {
      return;
    }
    startArtifactChat(navigate, { mode: 'edit', artifactId: summary.artifact_id }, t('artifact_fix_request', { error: text }));
  };
  // Only the local runtime's chats have artifact tools (an SSH runtime's don't),
  // and a new chat needs a Space whose chats do (`useArtifactChatsAvailable`).
  const canFix = summary.exists && onLocalRuntime && (Boolean(paneId) || artifactChats);

  // One quiet bar: Annotate and Share up front, the rest (the source, copy,
  // download) in a menu. The panel is narrow, so its Share is just an icon;
  // while the source shows, an eye button goes straight back to the preview.
  const compact = !renderHeader;
  const copy = () => {
    if (!artifact) return;
    void copyText(artifact.content).then((done) => done && notify.success(t('artifact_copied')));
  };
  // With assets, the download is the artifact's folder as a zip, which opens as it renders here.
  const download = async () => {
    if (!artifact) return;
    if (summary.asset_count && runtimeUrl) {
      downloadBlob(await fetchArtifactArchive(runtimeUrl, summary.artifact_id), `${folderName}.zip`);
      return;
    }
    downloadBlob(new Blob([artifact.content], { type: fileType.mediaType }), fileName);
  };
  const tools = (
    <div className="flex shrink-0 items-center gap-0.5">
      {showSource && (
        <IconButton
          icon={EyeIcon}
          label={t('artifact_preview')}
          tooltip={t('artifact_preview')}
          onClick={() => setShowSource(false)}
        />
      )}
      {annotateElements && (
        <IconButton
          icon={SquarePenIcon}
          label={t('artifact_annotate')}
          tooltip={t('artifact_annotate_title')}
          variant={annotateActive ? 'secondary' : 'ghost'}
          aria-pressed={annotateActive}
          onClick={() => setAnnotating((value) => !value)}
        />
      )}
      {summary.exists && (
        <span className={compact ? undefined : 'mx-1'}>
          <ShareArtifactButton runtimeUrl={runtimeUrl} artifactId={summary.artifact_id} compact={compact} />
        </span>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger render={<IconButton icon={EllipsisIcon} label={t('artifact_more')} disabled={!artifact} />} />
        <DropdownMenuContent align="end" className="w-44">
          {runnable && (
            <DropdownMenuItem onClick={() => setShowSource((value) => !value)}>
              {showSource ? <EyeIcon className="mr-2 size-3.5" /> : <CodeIcon className="mr-2 size-3.5" />}
              {showSource ? t('artifact_preview') : t('artifact_view_source')}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={copy}>
            <CopyIcon className="mr-2 size-3.5" />
            {t('artifact_copy')}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => void download()}>
            <DownloadIcon className="mr-2 size-3.5" />
            {t('artifact_download')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  const header = renderHeader ? (
    renderHeader(tools)
  ) : (
    <div className="workbench-content-header gap-1.5">
      {onBack && (
        <IconButton icon={ChevronLeftIcon} size="icon-xs" label={t('artifacts_back')} className="-ml-1" onClick={onBack} />
      )}
      <span title={t(ARTIFACT_KIND_LABEL_KEYS[look])} className="flex shrink-0">
        <ArtifactKindIcon kind={look} glow={false} muted={!summary.exists} className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="min-w-0 truncate text-sm font-medium" title={summary.path}>
          {artifact?.title ?? summary.title}
        </span>
        {building && <span className="shimmer shrink-0 text-xs text-muted-foreground">{t('artifact_building_badge')}</span>}
      </span>
      {tools}
      {onBack && onLocalRuntime && (
        <IconButton
          icon={Maximize2Icon}
          size="icon-xs"
          label={t('artifact_open_full_page')}
          tooltip={t('artifact_open_full_page')}
          onClick={() => void navigate({ to: '/artifacts/view/$artifactId', params: { artifactId: summary.artifact_id } })}
        />
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {header}

      {annotateActive && (
        <p className="shrink-0 border-b border-border/60 bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          {t('artifact_annotate_hint')}
        </p>
      )}

      {!summary.exists ? (
        building ? (
          <div className="relative min-h-0 flex-1">
            <ArtifactBuildingState kind={look} building />
          </div>
        ) : (
          <EmptyState icon={LayersIcon} title={t('artifact_file_missing')} description={t('artifact_file_missing_hint', { path: summary.path })} />
        )
      ) : detail.isError ? (
        <p role="alert" className="p-3 text-xs text-destructive">
          {t('artifact_load_failed')}
        </p>
      ) : !artifact ? (
        <div className="relative min-h-0 flex-1">
          <ArtifactBuildingState kind={look} building={building} />
        </div>
      ) : runnable && showSource ? (
        <CodeFileViewer
          path={summary.path}
          cacheKey={artifact.artifact_id}
          initialContent={artifact.content}
          className="min-h-0 flex-1"
        />
      ) : runnable ? (
        <ArtifactStage
          kind={artifact.kind}
          look={look}
          content={artifact.content}
          title={artifact.title}
          version={`${artifact.artifact_id}:${artifact.updated_at}`}
          assets={assets}
          assetsPending={assetsLoading}
          building={building}
          annotate={{
            enabled: annotateActive,
            hasPick: elementComment !== null,
            onPick: (pick, frame) => void commentOnPick(pick, frame),
            onExit: () => setAnnotating(false),
          }}
          onFix={canFix ? askToFix : undefined}
          onShowSource={() => setShowSource(true)}
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto text-sm leading-relaxed">
          <div className={layout === 'page' ? 'mx-auto max-w-3xl px-6 pb-16 pt-6' : 'px-3 pb-10 pt-3'}>
            {canAnnotate ? (
              <AnnotationTextSelection paneId={paneId} prepareDraft={prepareTextComment}>
                <MarkdownResponse dataImages>{inlineArtifactAssets(artifact.content, assets)}</MarkdownResponse>
              </AnnotationTextSelection>
            ) : (
              <MarkdownResponse dataImages>{inlineArtifactAssets(artifact.content, assets)}</MarkdownResponse>
            )}
          </div>
        </div>
      )}

      {elementComment && (
        <AnnotationAnchoredComposer
          paneId={paneId}
          draft={elementComment.draft}
          anchor={elementComment.anchor}
          onClose={() => setElementComment(null)}
        />
      )}
    </div>
  );
}

/** An element inside the frame, in the window's coordinates, kept within the frame's box. */
function frameElementAnchor(frame: HTMLIFrameElement, rect: ArtifactElementPick['rect']): AnnotationVirtualAnchor {
  return {
    contextElement: frame,
    getBoundingClientRect: () => {
      const box = frame.getBoundingClientRect();
      const top = Math.min(box.bottom, Math.max(box.top, box.top + rect.y));
      const bottom = Math.max(top, Math.min(box.bottom, box.top + rect.y + rect.height));
      const left = Math.min(box.right, Math.max(box.left, box.left + rect.x));
      const right = Math.max(left, Math.min(box.right, box.left + rect.x + rect.width));
      return new DOMRect(left, top, right - left, bottom - top);
    },
  };
}
