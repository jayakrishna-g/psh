import { httpResponse } from '../../../../../shared/http';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileIcon,
  LoaderCircleIcon,
  PresentationIcon,
  Rows3Icon,
  ScanSearchIcon,
  SquareIcon,
  XIcon,
} from 'lucide-react';
// Type-only import (erased) — the runtime module is loaded lazily so pptxviewjs
// + jszip + chart.js stay out of the main bundle until a .pptx is opened.
import type { PPTXViewer as PptxViewerInstance } from 'pptxviewjs';
import { Button } from '@/ui/button';
import { cn } from '@/lib/utils';
import { notify } from '@/features/notifications/notification-toast';
import { settle } from '@/lib/settle';

type ViewMode = 'single' | 'continuous';

/** The viewer library, loaded on first use. */
const loadPptxViewer = () => import('pptxviewjs');

// Filmstrip thumbnail size (16:9) for the single-mode slide picker.
const THUMB_WIDTH = 96;
const THUMB_HEIGHT = 54;

/** Size a canvas's backing store to a CSS box (DPR-aware for crisp slides). */
function sizeCanvas(canvas: HTMLCanvasElement, cssWidth: number, cssHeight: number): void {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.floor(cssWidth));
  const h = Math.max(1, Math.floor(cssHeight));
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  canvas.width = Math.floor(w * dpr);
  canvas.height = Math.floor(h * dpr);
}

/** Inner content size of an element (clientWidth/Height minus its padding). */
function contentBox(el: HTMLElement): { width: number; height: number } {
  const style = getComputedStyle(el);
  const px = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  const py = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  return {
    width: Math.max(1, el.clientWidth - px),
    height: Math.max(1, el.clientHeight - py),
  };
}

/** Promise wrapper around the callback-based canvas.toBlob. */
function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), type, quality));
}

/**
 * Renders a .pptx (bytes streamed from the cairnly-file:// protocol) via pptxviewjs.
 * Three modes: single slide (paginated), continuous (all slides stacked,
 * lazy-rendered on scroll), and a fullscreen slideshow. One PPTXViewer instance
 * is shared; renders are serialized so concurrent slide draws can't race.
 */
export function PptxViewer({
  fileUrl,
  path,
  onOpen,
  onAttachImage,
}: {
  fileUrl: string;
  /** Workspace-relative path — shown in the merged toolbar. */
  path: string;
  /** Open in an external editor (PowerPoint, etc.). */
  onOpen?: () => void;
  /**
   * Attach a captured slide image into this pane's chat composer. Returns true
   * when it landed in a composer; false (or absent) → fall back to the clipboard.
   */
  onAttachImage?: (file: File) => boolean;
}) {
  const { t } = useTranslation('chat');
  const viewerRef = useRef<PptxViewerInstance | null>(null);
  const renderChain = useRef<Promise<unknown>>(Promise.resolve());

  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [count, setCount] = useState(0);
  const [mode, setMode] = useState<ViewMode>('single');
  const [current, setCurrent] = useState(0);
  const [slideshow, setSlideshow] = useState(false);
  // Brief check-mark on the capture button right after a successful copy.
  const [copied, setCopied] = useState(false);
  // Bumped after a resize settles to remount the continuous slides (fresh
  // render at the new width); `resizing` shows an overlay during the transient.
  const [renderNonce, setRenderNonce] = useState(0);
  const [resizing, setResizing] = useState(false);

  const singleRef = useRef<HTMLDivElement | null>(null);
  const singleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const continuousRef = useRef<HTMLDivElement | null>(null);
  const showCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);

  // Serialize every draw against the single shared viewer instance.
  const enqueueRender = useCallback(
    (canvas: HTMLCanvasElement | null, slideIndex: number): Promise<void> => {
      const run = renderChain.current
        .catch(() => {})
        .then(async () => {
          const viewer = viewerRef.current;
          if (!viewer || !canvas) return;
          await viewer.render(canvas, { slideIndex });
        });
      renderChain.current = run;
      return run;
    },
    [],
  );

  const step = useCallback((delta: number) => {
    setCurrent((value) => {
      const total = viewerRef.current?.getSlideCount() ?? count;
      return Math.max(0, Math.min(value + delta, Math.max(0, total - 1)));
    });
  }, [count]);

  // Capture the current single-slide canvas as an image and add it to the chat
  // composer's pending attachments (the same place a pasted screenshot lands),
  // so the user can quote the slide and ask for changes in one click. When no
  // composer is reachable (e.g. a standalone mount) we fall back to copying the
  // image to the system clipboard. The canvas is same-origin (drawn from the
  // loaded ArrayBuffer) so it is never tainted — toBlob always succeeds.
  const captureSlide = useCallback(async () => {
    const canvas = singleCanvasRef.current;
    if (!canvas) return;
    const settled = await settle(async () => {
      await renderChain.current.catch(() => {}); // settle the in-flight draw first
      let blob = await canvasToBlob(canvas, 'image/png');
      // The composer rejects images over 5 MB; a busy slide can exceed that as
      // PNG, so re-encode to JPEG (still crisp enough to quote) when it does.
      if (blob && blob.size > 5_000_000) {
        blob = (await canvasToBlob(canvas, 'image/jpeg', 0.9)) ?? blob;
      }
      if (!blob) throw new Error('canvas.toBlob returned null');
      const ext = blob.type === 'image/jpeg' ? 'jpg' : 'png';
      const file = new File([blob], `slide-${current + 1}.${ext}`, { type: blob.type });

      if (onAttachImage?.(file)) {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
        notify.success(t('pptx_slide_attached'));
        return;
      }

      await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
      notify.success(t('pptx_slide_copied'));
    });
    if (!settled.ok) {
      notify.danger(t('pptx_slide_copy_failed'));
    }
  }, [onAttachImage, current, t]);

  // ── Load once per file ─────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    setError(null);
    setCurrent(0);
    setCount(0);
    void (async () => {
      const settled = await settle(async () => {
        const [{ PPTXViewer }, response] = await Promise.all([
          loadPptxViewer(),
          httpResponse(fileUrl),
        ]);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const bytes = await response.arrayBuffer();
        if (cancelled) return;
        const viewer = new PPTXViewer({ slideSizeMode: 'fit' });
        await viewer.loadFile(bytes);
        if (cancelled) {
          viewer.destroy();
          return;
        }
        viewerRef.current = viewer;
        setCount(viewer.getSlideCount());
        setStatus('ready');
      });
      if (!settled.ok) {
        const err = settled.error;
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setStatus('error');
        }
      }
    })();
    return () => {
      cancelled = true;
      viewerRef.current?.destroy();
      viewerRef.current = null;
    };
  }, [fileUrl]);

  // ── Single-slide render (also handles resize) ──────────────────────────────
  useEffect(() => {
    if (status !== 'ready' || mode !== 'single') return;
    const container = singleRef.current;
    const canvas = singleCanvasRef.current;
    if (!container || !canvas) return;
    const draw = (): void => {
      const box = contentBox(container);
      sizeCanvas(canvas, box.width, box.height);
      void enqueueRender(canvas, current);
    };
    draw();
    if (typeof ResizeObserver === 'undefined') return;
    let raf = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(draw);
    });
    observer.observe(container);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [status, mode, current, enqueueRender]);

  // ── Continuous render-on-resize ────────────────────────────────────────────
  // Per-slide observers proved unreliable, so detect width changes at the
  // container, show a "rendering" overlay, and remount the slide list once the
  // resize settles — each slide then re-renders fresh at the new width.
  useEffect(() => {
    if (status !== 'ready' || mode !== 'continuous') return;
    const el = continuousRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    let settle = 0;
    let reveal = 0;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width || el.clientWidth < 1) return;
      width = el.clientWidth;
      setResizing(true);
      window.clearTimeout(settle);
      window.clearTimeout(reveal);
      settle = window.setTimeout(() => {
        setRenderNonce((value) => value + 1);
        reveal = window.setTimeout(() => setResizing(false), 350);
      }, 160);
    });
    observer.observe(el);
    return () => {
      window.clearTimeout(settle);
      window.clearTimeout(reveal);
      observer.disconnect();
    };
  }, [status, mode]);

  // ── Slideshow render + keyboard nav + fullscreen ───────────────────────────
  useEffect(() => {
    if (!slideshow || status !== 'ready') return;
    const canvas = showCanvasRef.current;
    if (canvas) {
      sizeCanvas(canvas, window.innerWidth, window.innerHeight);
      void enqueueRender(canvas, current);
    }
    const onResize = (): void => {
      if (!showCanvasRef.current) return;
      sizeCanvas(showCanvasRef.current, window.innerWidth, window.innerHeight);
      void enqueueRender(showCanvasRef.current, current);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [slideshow, status, current, enqueueRender]);

  useEffect(() => {
    if (!slideshow) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'ArrowRight' || event.key === ' ' || event.key === 'PageDown') {
        event.preventDefault();
        step(1);
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        step(-1);
      } else if (event.key === 'Escape') {
        setSlideshow(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [slideshow, step]);

  const enterSlideshow = useCallback(() => {
    setSlideshow(true);
    requestAnimationFrame(() => overlayRef.current?.requestFullscreen?.().catch(() => {}));
  }, []);
  const exitSlideshow = useCallback(() => {
    setSlideshow(false);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  }, []);
  // If the user leaves OS fullscreen (Esc/gesture), close the overlay too.
  useEffect(() => {
    const onFs = (): void => {
      if (!document.fullscreenElement) setSlideshow(false);
    };
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/40 px-3 py-2">
        <FileIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-xs font-medium" title={path}>{path}</span>

        <div className="flex shrink-0 items-center rounded-md border border-border/60 p-0.5">
          <Button
            variant="ghost"
            size="icon"
            className={cn('h-6 w-6', mode === 'single' && 'state-selected text-foreground')}
            onClick={() => setMode('single')}
            title={t('pptx_view_single')}
            aria-pressed={mode === 'single'}
          >
            <SquareIcon className="h-3.5 w-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className={cn('h-6 w-6', mode === 'continuous' && 'state-selected text-foreground')}
            onClick={() => setMode('continuous')}
            title={t('pptx_view_continuous')}
            aria-pressed={mode === 'continuous'}
          >
            <Rows3Icon className="h-3.5 w-3.5" />
          </Button>
        </div>

        {mode === 'single' && status === 'ready' && count > 0 && (
          <div className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => step(-1)} disabled={current <= 0} aria-label={t('pptx_previous_slide')}>
              <ChevronLeftIcon className="h-4 w-4" />
            </Button>
            <span className="tabular-nums">{current + 1} / {count}</span>
            <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => step(1)} disabled={current >= count - 1} aria-label={t('pptx_next_slide')}>
              <ChevronRightIcon className="h-4 w-4" />
            </Button>
          </div>
        )}

        {mode === 'single' && status === 'ready' && count > 0 && (
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            onClick={() => void captureSlide()}
            title={t('pptx_attach_slide')}
            aria-label={t('pptx_attach_slide')}
          >
            {copied ? (
              <CheckIcon className="h-3.5 w-3.5 text-success" />
            ) : (
              <ScanSearchIcon className="h-3.5 w-3.5" />
            )}
          </Button>
        )}

        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6 shrink-0"
          onClick={enterSlideshow}
          disabled={status !== 'ready'}
          title={t('pptx_slideshow')}
          aria-label={t('pptx_slideshow')}
        >
          <PresentationIcon className="h-3.5 w-3.5" />
        </Button>
        <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0" onClick={() => void navigator.clipboard?.writeText(path)} title={t('copy_path')}>
          <CopyIcon className="h-3 w-3" />
        </Button>
        {onOpen && (
          <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0" onClick={onOpen} title={t('open_in_editor')}>
            <ExternalLinkIcon className="h-3 w-3" />
          </Button>
        )}
      </div>

      {status === 'loading' && (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <LoaderCircleIcon className="h-4 w-4 animate-spin" />
          {t('pptx_loading')}
        </div>
      )}
      {status === 'error' && (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 p-6 text-center">
          <p className="text-sm font-medium">{t('pptx_load_failed')}</p>
          {error && <p className="max-w-sm text-xs text-muted-foreground">{error}</p>}
        </div>
      )}

      {status === 'ready' && mode === 'single' && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div ref={singleRef} className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-muted/20 p-3">
            <canvas ref={singleCanvasRef} className="max-h-full max-w-full rounded-sm shadow-xs" />
          </div>
          {count > 1 && (
            <SlideFilmstrip
              count={count}
              current={current}
              onSelect={setCurrent}
              enqueueRender={enqueueRender}
            />
          )}
        </div>
      )}

      {status === 'ready' && mode === 'continuous' && (
        <div ref={continuousRef} className="relative min-h-0 flex-1 overflow-auto bg-muted/20">
          {/* Slides fill the pane width (no max-width cap). On resize we remount
              this list (via renderNonce) so every slide re-renders fresh at the
              new width — the overlay below covers the brief re-render. */}
          <div key={renderNonce} className="flex flex-col gap-3 p-3">
            {Array.from({ length: count }, (_, index) => (
              <SlideThumb key={index} index={index} enqueueRender={enqueueRender} />
            ))}
          </div>
          {resizing && (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 bg-background/70 text-xs text-muted-foreground backdrop-blur-xs">
              <LoaderCircleIcon className="h-4 w-4 animate-spin" />
              {t('pptx_rendering')}
            </div>
          )}
        </div>
      )}

      {slideshow && (
        <div
          ref={overlayRef}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black"
          onClick={() => step(1)}
        >
          <canvas ref={showCanvasRef} className="max-h-full max-w-full" />
          <div className="absolute right-3 top-3 flex items-center gap-3" onClick={(event) => event.stopPropagation()}>
            <span className="text-xs tabular-nums text-white/70">{current + 1} / {count}</span>
            <Button variant="ghost" size="icon" className="h-7 w-7 text-white/80 hover:bg-hover hover:text-white" onClick={exitSlideshow} aria-label={t('pptx_exit_slideshow')}>
              <XIcon className="h-4 w-4" />
            </Button>
          </div>
          <div className="absolute inset-x-0 bottom-4 flex items-center justify-center gap-6" onClick={(event) => event.stopPropagation()}>
            <Button variant="ghost" size="icon" className="h-9 w-9 text-white/80 hover:bg-hover hover:text-white" onClick={() => step(-1)} disabled={current <= 0} aria-label={t('pptx_previous_slide')}>
              <ChevronLeftIcon className="h-5 w-5" />
            </Button>
            <Button variant="ghost" size="icon" className="h-9 w-9 text-white/80 hover:bg-hover hover:text-white" onClick={() => step(1)} disabled={current >= count - 1} aria-label={t('pptx_next_slide')}>
              <ChevronRightIcon className="h-5 w-5" />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * One slide in continuous mode. Renders to its canvas at the panel's CURRENT
 * width once it scrolls into view. Resize is handled by the parent remounting
 * the whole list (a fresh mount re-runs this render at the new width), so this
 * component only needs the lazy first-render path.
 */
function SlideThumb({
  index,
  enqueueRender,
}: {
  index: number;
  enqueueRender: (canvas: HTMLCanvasElement | null, slideIndex: number) => Promise<void>;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [rendered, setRendered] = useState(false);

  const renderNow = useCallback(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const width = wrap.clientWidth;
    if (width < 1) return;
    const dpr = window.devicePixelRatio || 1;
    const height = Math.round((width * 9) / 16);
    // Backing store only (CSS `h-full w-full` governs display) at the live width.
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    void enqueueRender(canvas, index).then(() => setRendered(true));
  }, [index, enqueueRender]);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    if (typeof IntersectionObserver === 'undefined') {
      renderNow(); // no IntersectionObserver → render eagerly
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        io.disconnect(); // render once; the parent remounts us on resize
        renderNow();
      },
      { rootMargin: '300px 0px' },
    );
    io.observe(wrap);
    return () => io.disconnect();
  }, [renderNow]);

  return (
    <div
      ref={wrapRef}
      className="relative w-full overflow-hidden rounded-sm border border-border/40 bg-background shadow-xs"
      style={{ aspectRatio: '16 / 9' }}
    >
      <canvas ref={canvasRef} className="h-full w-full" />
      {!rendered && (
        <div className="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">
          {index + 1}
        </div>
      )}
    </div>
  );
}

/**
 * Horizontal slide picker shown under the slide in single mode. Thumbnails are
 * lazy-rendered (only as they scroll into the strip) and the active one is kept
 * centered in view as the slide changes. When the strip overflows, prev/next
 * buttons page through it (the scrollbar itself is hidden).
 */
function SlideFilmstrip({
  count,
  current,
  onSelect,
  enqueueRender,
}: {
  count: number;
  current: number;
  onSelect: (index: number) => void;
  enqueueRender: (canvas: HTMLCanvasElement | null, slideIndex: number) => Promise<void>;
}) {
  const { t } = useTranslation('chat');
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  const updateArrows = useCallback(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const max = strip.scrollWidth - strip.clientWidth;
    setOverflowing(max > 1);
    setCanLeft(strip.scrollLeft > 1);
    setCanRight(strip.scrollLeft < max - 1);
  }, []);

  // Center the active thumbnail (scroll the strip only — not its ancestors).
  useEffect(() => {
    const strip = stripRef.current;
    const child = strip?.children[current] as HTMLElement | undefined;
    if (!strip || !child) return;
    const target = child.offsetLeft - strip.clientWidth / 2 + child.clientWidth / 2;
    strip.scrollTo({ left: Math.max(0, target), behavior: 'smooth' });
  }, [current]);

  // Recompute arrow state on mount, slide-count change, and panel resize.
  useEffect(() => {
    updateArrows();
    const strip = stripRef.current;
    if (!strip || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateArrows);
    ro.observe(strip);
    return () => ro.disconnect();
  }, [updateArrows, count]);

  const page = useCallback((dir: number) => {
    const strip = stripRef.current;
    if (!strip) return;
    strip.scrollBy({ left: dir * strip.clientWidth * 0.8, behavior: 'smooth' });
  }, []);

  return (
    <div className="flex shrink-0 items-center gap-1 border-t border-border/40 bg-background/60 px-2 py-2">
      {/* Fixed-width side slots keep the strip's width constant whether or not
          the arrows are shown, so toggling them can't oscillate the overflow. */}
      <div className="w-7 shrink-0">
        {overflowing && (
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={() => page(-1)}
            disabled={!canLeft}
            aria-label={t('pptx_previous_slide')}
          >
            <ChevronLeftIcon className="h-4 w-4" />
          </Button>
        )}
      </div>
      <div
        ref={stripRef}
        onScroll={updateArrows}
        className="relative flex flex-1 items-center gap-2 overflow-x-auto [&::-webkit-scrollbar]:hidden"
      >
        {Array.from({ length: count }, (_, index) => (
          <FilmstripThumb
            key={index}
            index={index}
            active={index === current}
            rootRef={stripRef}
            onSelect={onSelect}
            enqueueRender={enqueueRender}
          />
        ))}
      </div>
      <div className="w-7 shrink-0">
        {overflowing && (
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={() => page(1)}
            disabled={!canRight}
            aria-label={t('pptx_next_slide')}
          >
            <ChevronRightIcon className="h-4 w-4" />
          </Button>
        )}
      </div>
    </div>
  );
}

/** One fixed-size, lazy-rendered thumbnail in the single-mode filmstrip. */
function FilmstripThumb({
  index,
  active,
  rootRef,
  onSelect,
  enqueueRender,
}: {
  index: number;
  active: boolean;
  rootRef: React.RefObject<HTMLDivElement | null>;
  onSelect: (index: number) => void;
  enqueueRender: (canvas: HTMLCanvasElement | null, slideIndex: number) => Promise<void>;
}) {
  const { t } = useTranslation('chat');
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [rendered, setRendered] = useState(false);

  const renderNow = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(THUMB_WIDTH * dpr);
    canvas.height = Math.floor(THUMB_HEIGHT * dpr);
    void enqueueRender(canvas, index).then(() => setRendered(true));
  }, [index, enqueueRender]);

  useEffect(() => {
    const button = buttonRef.current;
    if (!button) return;
    if (typeof IntersectionObserver === 'undefined') {
      renderNow(); // no IntersectionObserver → render eagerly
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        io.disconnect(); // render once — thumbnails are fixed-size
        renderNow();
      },
      { root: rootRef.current, rootMargin: '0px 200px' },
    );
    io.observe(button);
    return () => io.disconnect();
  }, [renderNow, rootRef]);

  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={() => onSelect(index)}
      aria-label={t('pptx_go_to_slide', { number: index + 1 })}
      aria-current={active}
      style={{ width: THUMB_WIDTH, height: THUMB_HEIGHT }}
      className={cn(
        'relative shrink-0 overflow-hidden rounded-sm border bg-background transition',
        active
          ? 'border-primary ring-1 ring-primary'
          : 'border-border/50 hover:border-border',
      )}
    >
      <canvas ref={canvasRef} className="h-full w-full" />
      {!rendered && (
        <span className="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">
          {index + 1}
        </span>
      )}
    </button>
  );
}
