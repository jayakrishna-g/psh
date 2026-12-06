/**
 * The large view of a drawing (a pele diagram or an ```svg block), opened from
 * its hover bar.
 *
 * It opens as wide as the window allows, up to twice the drawing's natural
 * size, and scrolls when the drawing is taller than the window, so a long
 * sequence diagram reads at full width instead of shrinking to fit. The stage
 * scrolls natively (wheel, trackpad, scroll bars) and pans by dragging;
 * ⌘/Ctrl + wheel and pinch zoom around the pointer. The bar at the bottom zooms
 * in and out, returns to natural size and fits the whole drawing; `+`, `-`,
 * `0` and `f` do the same from the keyboard.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MinusIcon, PlusIcon, ScanIcon } from 'lucide-react';

import { Dialog, DialogContent, DialogTitle } from '@/ui/dialog';
import { cn } from '@/lib/utils';
import {
  DRAWING_ZOOM_STEP,
  centredOffset,
  clampDrawingScale,
  containScale,
  openingScale,
  scrollAfterZoom,
  type Size,
} from './drawing-viewer-scale';

interface DrawingViewerProps {
  /** Sanitized markup of the drawing on screen; null when closed. */
  markup: string | null;
  className: string;
  style?: CSSProperties;
  onClose: () => void;
}

export function DrawingViewer({ markup, className, style, onClose }: DrawingViewerProps) {
  const { t } = useTranslation('chat');
  return (
    <Dialog open={markup !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex h-[88vh] w-[94vw] max-w-[94vw] flex-col gap-0 overflow-hidden p-0 sm:max-w-[94vw]">
        <DialogTitle className="sr-only">{t('drawing_expand')}</DialogTitle>
        {markup !== null && <Stage markup={markup} className={className} style={style} />}
      </DialogContent>
    </Dialog>
  );
}

function naturalSize(svg: SVGSVGElement): Size {
  const box = svg.viewBox?.baseVal;
  if (box && box.width > 0 && box.height > 0) return { width: box.width, height: box.height };
  const width = svg.width?.baseVal?.value ?? 0;
  const height = svg.height?.baseVal?.value ?? 0;
  if (width > 0 && height > 0) return { width, height };
  const rect = svg.getBoundingClientRect();
  return { width: Math.max(rect.width, 1), height: Math.max(rect.height, 1) };
}

function Stage({ markup, className, style }: { markup: string; className: string; style?: CSSProperties }) {
  const { t } = useTranslation('chat');
  const stage = useRef<HTMLDivElement>(null);
  const drawing = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<Size | null>(null);
  const [view, setView] = useState<Size>({ width: 0, height: 0 });
  const [scale, setScale] = useState(1);
  // Scroll to apply once the new size is laid out (keeps the zoom anchor still).
  const pendingScroll = useRef<{ left: number; top: number } | null>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  // Measure the drawing once, take it out of its inline sizing, and open at
  // the opening scale for the stage.
  useLayoutEffect(() => {
    const svg = drawing.current?.querySelector('svg');
    const element = stage.current;
    if (!svg || !element) return;
    const size = naturalSize(svg);
    svg.removeAttribute('width');
    svg.removeAttribute('height');
    svg.style.maxWidth = 'none';
    svg.style.display = 'block';
    const box = { width: element.clientWidth, height: element.clientHeight };
    setNatural(size);
    setView(box);
    setScale(openingScale(size, box));
    element.focus({ preventScroll: true });
  }, [markup]);

  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setView({ width: element.clientWidth, height: element.clientHeight }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const drawn = natural ? { width: natural.width * scale, height: natural.height * scale } : { width: 0, height: 0 };
  const offset = centredOffset(drawn, view);

  useLayoutEffect(() => {
    const svg = drawing.current?.querySelector('svg');
    if (svg) {
      svg.style.width = `${drawn.width}px`;
      svg.style.height = `${drawn.height}px`;
    }
    const element = stage.current;
    if (element && pendingScroll.current) {
      element.scrollLeft = pendingScroll.current.left;
      element.scrollTop = pendingScroll.current.top;
      pendingScroll.current = null;
    }
  }, [drawn.width, drawn.height]);

  const zoomTo = useCallback(
    (next: number, anchor?: { x: number; y: number }) => {
      const element = stage.current;
      if (!element || !natural) return;
      const to = clampDrawingScale(next);
      if (to === scale) return;
      const point = anchor ?? { x: element.clientWidth / 2, y: element.clientHeight / 2 };
      const box = { width: element.clientWidth, height: element.clientHeight };
      const sized = (s: number) => ({ width: natural.width * s, height: natural.height * s });
      pendingScroll.current = scrollAfterZoom({ left: element.scrollLeft, top: element.scrollTop }, point, scale, to, {
        before: centredOffset(sized(scale), box),
        after: centredOffset(sized(to), box),
      });
      setScale(to);
    },
    [natural, scale],
  );

  // ⌘/Ctrl + wheel and trackpad pinch (which Chromium reports as ctrl+wheel)
  // zoom around the pointer; a plain wheel scrolls. Needs a non-passive listener.
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      zoomTo(scale * Math.exp(-event.deltaY * 0.01), { x: event.clientX - rect.left, y: event.clientY - rect.top });
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [scale, zoomTo]);

  const fit = () => natural && zoomTo(containScale(natural, view));

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={stage}
        tabIndex={0}
        aria-label={t('drawing_expand')}
        className={cn(
          'cairnly-drawing-stage absolute inset-0 overflow-auto outline-none',
          dragging ? 'cursor-grabbing select-none' : 'cursor-grab',
        )}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          const element = event.currentTarget;
          drag.current = { x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop };
          element.setPointerCapture(event.pointerId);
          setDragging(true);
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (!start) return;
          event.currentTarget.scrollLeft = start.left - (event.clientX - start.x);
          event.currentTarget.scrollTop = start.top - (event.clientY - start.y);
        }}
        onPointerUp={() => {
          drag.current = null;
          setDragging(false);
        }}
        onPointerCancel={() => {
          drag.current = null;
          setDragging(false);
        }}
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey || event.altKey) return;
          if (event.key === '+' || event.key === '=') zoomTo(scale * DRAWING_ZOOM_STEP);
          else if (event.key === '-' || event.key === '_') zoomTo(scale / DRAWING_ZOOM_STEP);
          else if (event.key === '0') zoomTo(1);
          else if (event.key === 'f') fit();
          else return;
          event.preventDefault();
        }}
      >
        <div
          className="relative"
          style={{ width: Math.max(drawn.width, view.width), height: Math.max(drawn.height, view.height) }}
        >
          <div
            ref={drawing}
            className={cn('absolute', className)}
            style={{ ...style, left: offset.x, top: offset.y, width: drawn.width, height: drawn.height, visibility: natural ? undefined : 'hidden' }}
            // Already-sanitized markup taken from the drawing on screen.
            dangerouslySetInnerHTML={{ __html: markup }}
          />
        </div>
      </div>
      <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-lg border border-border bg-background/95 p-0.5 shadow-sm">
        <ViewerButton label={t('drawing_zoom_out')} onClick={() => zoomTo(scale / DRAWING_ZOOM_STEP)}>
          <MinusIcon className="size-3.5" />
        </ViewerButton>
        <button
          type="button"
          title={t('drawing_zoom_actual')}
          aria-label={t('drawing_zoom_actual')}
          onClick={() => zoomTo(1)}
          className="min-w-12 rounded px-1.5 py-1 text-xs tabular-nums text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {Math.round(scale * 100)}%
        </button>
        <ViewerButton label={t('drawing_zoom_in')} onClick={() => zoomTo(scale * DRAWING_ZOOM_STEP)}>
          <PlusIcon className="size-3.5" />
        </ViewerButton>
        <ViewerButton label={t('drawing_zoom_fit')} onClick={fit}>
          <ScanIcon className="size-3.5" />
        </ViewerButton>
      </div>
    </div>
  );
}

function ViewerButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {children}
    </button>
  );
}
