/**
 * Live thumbnails for the Artifacts page: the artifact itself, drawn small.
 *
 * Decks show their first slide, posters their canvas, pages and components
 * their top, all running in the same opaque-origin sandbox as the full view
 * (rendered at a fixed virtual size and scaled to the card). Documents and
 * plans show their opening as a page of Markdown. A thumbnail loads its
 * artifact only once its card comes near the viewport, and stays put after.
 */

import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { inlineArtifactAssets } from 'cairnly-runtime-bindings/artifact';
import type { ArtifactKind } from 'cairnly-runtime-bindings/types';

import { MarkdownResponse } from '@/features/chat/components/message-bubble/markdown-response';
import { cn } from '@/lib/utils';
import { ArtifactHtmlFrame } from '../artifact-html-frame';
import { ArtifactKindTile } from '../ArtifactKindIcon';
import { artifactThumbnailPage } from '../artifact-kinds';
import { useArtifact, useArtifactAssets, useSharedArtifact } from '../artifact-queries';

/** Pages render at this size, then scale to the card (16:10, like the card). */
const FRAME_WIDTH = 1280;
const FRAME_HEIGHT = 800;
/** Markdown is set on a page this wide before scaling. */
const PAPER_WIDTH = 720;
/** How much of a document the thumbnail renders. */
const PREVIEW_CHARS = 1800;

/** True once the element has come within a screen of the viewport. */
function useSeen<T extends Element>(): [RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || seen) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
      },
      { rootMargin: '100% 0px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [seen]);
  return [ref, seen];
}

function useWidth(ref: RefObject<Element | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** The opening of a Markdown document, with any fence it cuts through closed. */
export function markdownExcerpt(content: string): string {
  if (content.length <= PREVIEW_CHARS) return content;
  const cut = content.slice(0, PREVIEW_CHARS);
  const end = cut.lastIndexOf('\n');
  const excerpt = end > PREVIEW_CHARS / 2 ? cut.slice(0, end) : cut;
  const fences = excerpt.match(/^\s*(`{3,}|~{3,})/gm)?.length ?? 0;
  return fences % 2 === 1 ? `${excerpt}\n\`\`\`` : excerpt;
}

type PreviewState = 'waiting' | 'ready' | 'missing' | 'failed';

type ArtifactPreviewProps = {
  kind: ArtifactKind;
  title: string;
  content: string | undefined;
  /** When the content last changed; a new value redraws the preview. */
  version: string;
  /** Its images and fonts as URLs, by the `assets/…` path it uses. */
  assets?: Readonly<Record<string, string>>;
  state: PreviewState;
};

/** What a card shows above its title: the artifact, or a quiet placeholder until it loads. */
function ArtifactPreview({ kind, title, content, version, assets, state }: ArtifactPreviewProps) {
  const { t } = useTranslation('chat');
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  const page = useMemo(
    () => (state === 'ready' && content !== undefined ? artifactThumbnailPage(kind, content, title, assets) : null),
    [assets, content, kind, state, title],
  );
  const markdown = state === 'ready' && content !== undefined && page === null;

  return (
    <div ref={box} className="absolute inset-0 overflow-hidden">
      {page !== null && width > 0 && (
        <div
          className="absolute left-0 top-0 origin-top-left"
          style={{ width: FRAME_WIDTH, height: FRAME_HEIGHT, transform: `scale(${width / FRAME_WIDTH})` }}
        >
          <ArtifactHtmlFrame contentKey={version} html={page} title={title} preview />
        </div>
      )}
      {markdown && width > 0 && (
        <div className="absolute inset-x-[9%] bottom-0 top-[9%] overflow-hidden rounded-t-md bg-card shadow-elevation-1">
          <div
            aria-hidden
            className="pointer-events-none origin-top-left select-none px-10 pt-8 text-sm leading-relaxed"
            style={{ width: PAPER_WIDTH, transform: `scale(${(width * 0.82) / PAPER_WIDTH})` }}
          >
            <MarkdownResponse dataImages>{inlineArtifactAssets(markdownExcerpt(content!), assets)}</MarkdownResponse>
          </div>
          <div className="absolute inset-x-0 bottom-0 h-1/3 bg-linear-to-t from-card to-transparent" />
        </div>
      )}
      {state !== 'ready' && (
        <div className="flex h-full flex-col items-center justify-center gap-2">
          <ArtifactKindTile
            kind={kind}
            size="lg"
            muted={state === 'missing'}
            className={cn(state === 'waiting' && 'animate-pulse motion-reduce:animate-none')}
          />
          {state === 'missing' && <span className="text-2xs text-muted-foreground">{t('artifact_file_missing')}</span>}
        </div>
      )}
    </div>
  );
}

function previewState(seen: boolean, query: { isError: boolean; data?: unknown }): PreviewState {
  if (query.isError) return 'failed';
  return seen && query.data ? 'ready' : 'waiting';
}

/** One of the user's artifacts, from the runtime that holds it. */
export function LibraryThumbnail({
  runtimeUrl,
  artifactId,
  kind,
  title,
  exists,
  updatedAt,
  assetCount,
}: {
  runtimeUrl: string | null;
  artifactId: string;
  kind: ArtifactKind;
  title: string;
  exists: boolean;
  updatedAt: string;
  assetCount?: number;
}) {
  const [ref, seen] = useSeen<HTMLDivElement>();
  const detail = useArtifact(runtimeUrl, seen && exists ? artifactId : null);
  const { assets, loading } = useArtifactAssets(runtimeUrl, seen && exists ? artifactId : null, assetCount);
  const state = exists ? previewState(seen, detail) : 'missing';
  return (
    <div ref={ref} className="absolute inset-0">
      <ArtifactPreview
        kind={kind}
        title={title}
        content={detail.data?.content}
        version={`${detail.data?.updated_at ?? updatedAt}:${Object.keys(assets).length}`}
        assets={assets}
        state={state === 'ready' && loading ? 'waiting' : state}
      />
    </div>
  );
}

/** An artifact someone shared, from the web client. */
export function SharedThumbnail({
  shareId,
  kind,
  title,
  updatedAt,
}: {
  shareId: string;
  kind: ArtifactKind;
  title: string;
  updatedAt: string;
}) {
  const [ref, seen] = useSeen<HTMLDivElement>();
  const shared = useSharedArtifact(shareId, seen);
  return (
    <div ref={ref} className="absolute inset-0">
      <ArtifactPreview
        kind={kind}
        title={title}
        content={shared.data?.content}
        version={updatedAt}
        assets={shared.data?.assets}
        state={previewState(seen, shared)}
      />
    </div>
  );
}
