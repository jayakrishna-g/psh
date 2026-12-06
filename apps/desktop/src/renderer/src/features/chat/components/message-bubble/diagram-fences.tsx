/**
 * Drawings in Markdown replies: ```mermaid blocks drawn by pele and ```svg
 * blocks drawn as they are, both straight into the chat (no iframe).
 *
 * Streamdown hands each fence to these components (`plugins.renderers`) with
 * `isIncomplete` while the fence is still streaming: until it closes the block
 * shows its source, so nothing is laid out on every chunk. Then:
 *   - mermaid: pele (`pele/lazy`) loads once, plus one chunk per diagram type,
 *     and renders SVG that DOMPurify cleans (no links, images, `<style>` or
 *     embedded HTML). Colours come from `--pele-*` variables that globals.css
 *     points at the app's tokens, so a theme change restyles it in place.
 *   - svg: the agent's markup, cleaned (`inline-svg-markup.ts`) and with its
 *     ids prefixed per block. Its wrapper carries the app's theme as full
 *     colours and the design kit's classes, so `var(--chart-1)` and `.c-blue`
 *     work as they do in an inline page.
 *
 * A hover bar switches between drawing and source, copies the source, saves a
 * PNG and opens the drawing large. A drawing that fails shows why, with its
 * source.
 */

import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import DOMPurify from 'dompurify';
import { useTranslation } from 'react-i18next';
import type { CustomRendererProps } from 'streamdown';
import { CodeIcon, CopyIcon, DownloadIcon, Maximize2Icon, ShapesIcon } from 'lucide-react';
import { designKitSvgCss } from 'cairnly-runtime-bindings/inline-html';

import { downloadBlob } from '@/lib/download';
import { cn } from '@/lib/utils';
import { exportSvgToPng } from './diagram-export';
import { DrawingViewer } from './drawing-viewer';
import {
  DIAGRAM_SVG_PURIFY,
  INLINE_SVG_PURIFY,
  inlineSvgMaxWidth,
  inlineSvgSource,
  isSafeSvgAttribute,
  prefixSvgIds,
} from './inline-svg-markup';
import { useInlineVisualTheme } from './inline-visual-theme';

type Pele = typeof import('pele/lazy');

let peleLoad: Promise<Pele | null> | null = null;

function loadPele(): Promise<Pele | null> {
  peleLoad ??= import('pele/lazy').then(
    (pele) => pele,
    () => {
      peleLoad = null;
      return null;
    },
  );
  return peleLoad;
}

let purifier: ReturnType<typeof DOMPurify> | null = null;

function purify(): ReturnType<typeof DOMPurify> {
  if (purifier) return purifier;
  purifier = DOMPurify(window);
  // References may point only inside the drawing; no handlers, no remote url().
  purifier.addHook('uponSanitizeAttribute', (_node, data) => {
    if (!isSafeSvgAttribute(data.attrName, data.attrValue)) data.keepAttr = false;
  });
  return purifier;
}

const sanitizeDiagram = (svg: string): Node =>
  purify().sanitize(svg, { ...DIAGRAM_SVG_PURIFY, FORBID_TAGS: [...DIAGRAM_SVG_PURIFY.FORBID_TAGS], FORBID_ATTR: [...DIAGRAM_SVG_PURIFY.FORBID_ATTR] });

// The design kit's SVG classes, scoped to ```svg blocks, added to the page once.
const KIT_STYLE_ID = 'cairnly-inline-svg-kit';
function ensureKitStyle(): void {
  if (document.getElementById(KIT_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = KIT_STYLE_ID;
  style.textContent = designKitSvgCss('.cairnly-inline-svg');
  document.head.append(style);
}

type Kind = 'mermaid' | 'svg';

export const MermaidFence = memo(function MermaidFence({ code, isIncomplete }: CustomRendererProps) {
  return <DrawingFence kind="mermaid" code={code} isIncomplete={isIncomplete} />;
});

export const SvgFence = memo(function SvgFence({ code, isIncomplete }: CustomRendererProps) {
  return <DrawingFence kind="svg" code={code} isIncomplete={isIncomplete} />;
});

function DrawingFence({ kind, code, isIncomplete }: { kind: Kind; code: string; isIncomplete: boolean }) {
  const { t } = useTranslation('chat');
  const [showSource, setShowSource] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const drawing = useRef<HTMLDivElement>(null);
  const source = code.trim();
  const drawable = !isIncomplete && source.length > 0 && !showSource;
  const svg = () => drawing.current?.querySelector('svg') ?? null;
  const theme = useInlineVisualTheme();
  const wrapperStyle = kind === 'svg' ? (theme.variables as CSSProperties) : undefined;

  const save = async () => {
    const element = svg();
    if (!element || !drawing.current) return;
    const background = getComputedStyle(document.body).backgroundColor;
    downloadBlob(await exportSvgToPng(element, background || '#ffffff'), kind === 'svg' ? 'drawing.png' : 'diagram.png');
  };

  return (
    <div className="cairnly-drawing group/drawing relative my-[var(--typeset-flow)] w-full" data-kind={kind}>
      {!isIncomplete && (
        <div className="absolute right-1 top-1 z-10 flex gap-0.5 rounded-md bg-background/90 opacity-0 transition-opacity focus-within:opacity-100 group-hover/drawing:opacity-100">
          <ToolbarButton
            label={showSource ? t('drawing_show_drawing') : t('drawing_show_source')}
            onClick={() => setShowSource((value) => !value)}
          >
            {showSource ? <ShapesIcon className="size-3.5" /> : <CodeIcon className="size-3.5" />}
          </ToolbarButton>
          <ToolbarButton label={t('drawing_copy_source')} onClick={() => void navigator.clipboard.writeText(source)}>
            <CopyIcon className="size-3.5" />
          </ToolbarButton>
          {drawable && !error && (
            <>
              <ToolbarButton label={t('diagram_download_png')} onClick={() => void save()}>
                <DownloadIcon className="size-3.5" />
              </ToolbarButton>
              <ToolbarButton
                label={t('drawing_expand')}
                onClick={() => {
                  const element = svg();
                  if (element) setExpanded(element.outerHTML);
                }}
              >
                <Maximize2Icon className="size-3.5" />
              </ToolbarButton>
            </>
          )}
        </div>
      )}
      {drawable ? (
        <>
          {error && (
            <p className="m-0 px-3 pt-2 text-xs text-destructive">
              {t('drawing_failed', { reason: error })}
            </p>
          )}
          <div
            ref={drawing}
            className={cn('flex w-full justify-center overflow-x-auto', kind === 'svg' ? 'cairnly-inline-svg' : 'cairnly-diagram', error && 'hidden')}
            style={wrapperStyle}
          >
            {kind === 'mermaid' ? (
              <MermaidDrawing source={source} onError={setError} />
            ) : (
              <SvgDrawing source={source} onError={setError} />
            )}
          </div>
          {error && <SourceView source={source} />}
        </>
      ) : (
        <SourceView source={source} />
      )}
      <DrawingViewer
        markup={expanded}
        className={kind === 'svg' ? 'cairnly-inline-svg' : 'cairnly-diagram'}
        style={wrapperStyle}
        onClose={() => setExpanded(null)}
      />
    </div>
  );
}

function ToolbarButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="rounded p-1 text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
    </button>
  );
}

function SourceView({ source }: { source: string }) {
  return (
    <pre className="cairnly-drawing-source m-0 overflow-x-auto whitespace-pre p-3 font-mono text-xs leading-relaxed">
      {source}
    </pre>
  );
}

function MermaidDrawing({ source, onError }: { source: string; onError: (error: string | null) => void }) {
  const { t } = useTranslation('chat');
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    let mounted: { destroy(): void } | undefined;
    void loadPele().then(async (pele) => {
      if (cancelled) return;
      if (!pele) return onError(t('drawing_renderer_failed'));
      let type: ReturnType<Pele['detectType']>;
      try {
        type = pele.detectType(source);
      } catch {
        type = null;
      }
      if (!type) return onError(t('drawing_unknown_type'));
      const loaded = await pele.load(type).catch(() => false);
      if (cancelled || !container.current) return;
      if (!loaded) return onError(t('drawing_renderer_failed'));
      mounted = pele.mount(container.current, source, {
        links: false,
        images: false,
        zoom: false,
        // Keep the author's direction; a wide diagram scales down to fit.
        autoDirection: false,
        sanitize: sanitizeDiagram,
        onRender: () => onError(null),
        onError: (error) => onError(error instanceof Error ? error.message : String(error)),
      });
    });
    return () => {
      cancelled = true;
      mounted?.destroy();
    };
  }, [onError, source, t]);

  return <div ref={container} className="w-full" />;
}

function SvgDrawing({ source, onError }: { source: string; onError: (error: string | null) => void }) {
  const { t } = useTranslation('chat');
  const prefix = `svg${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const container = useRef<HTMLDivElement>(null);
  const fragment = useMemo(() => {
    const markup = inlineSvgSource(source);
    if (!markup) return null;
    return purify().sanitize(prefixSvgIds(markup, prefix), {
      ...INLINE_SVG_PURIFY,
      FORBID_TAGS: [...INLINE_SVG_PURIFY.FORBID_TAGS],
      FORBID_ATTR: [...INLINE_SVG_PURIFY.FORBID_ATTR],
    }) as DocumentFragment;
  }, [prefix, source]);

  useLayoutEffect(() => {
    ensureKitStyle();
    const element = container.current;
    if (!element) return;
    const svg = fragment?.querySelector('svg');
    if (!svg) {
      element.replaceChildren();
      onError(t('drawing_not_svg'));
      return;
    }
    const drawn = svg.cloneNode(true) as SVGSVGElement;
    const maxWidth = inlineSvgMaxWidth(drawn.getAttribute('viewBox'));
    drawn.style.width = '100%';
    if (maxWidth) drawn.style.maxWidth = `min(100%, ${maxWidth}px)`;
    element.replaceChildren(drawn);
    onError(null);
  }, [fragment, onError, t]);

  return <div ref={container} className="w-full [&>svg]:mx-auto [&>svg]:block [&>svg]:h-auto [&>svg]:max-w-full" />;
}
