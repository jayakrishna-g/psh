import { useRef, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';

export const DEFAULT_FILE_TREE_WIDTH = 280;
export const MIN_FILE_TREE_WIDTH = 160;
export const MAX_FILE_TREE_WIDTH = 640;

export function clampFileTreeWidth(width: number): number {
  return Number.isFinite(width)
    ? Math.max(MIN_FILE_TREE_WIDTH, Math.min(MAX_FILE_TREE_WIDTH, width))
    : DEFAULT_FILE_TREE_WIDTH;
}

export function FileTreeResizeHandle({
  width,
  onResize,
}: {
  width: number;
  onResize: (width: number) => void;
}) {
  const { t } = useTranslation('chat');
  const drag = useRef<{
    pointerId: number;
    startX: number;
    width: number;
  } | null>(null);
  const widthAtHandle = (element: HTMLButtonElement) =>
    element.parentElement?.getBoundingClientRect().width ??
    DEFAULT_FILE_TREE_WIDTH;
  const endDrag = (event: PointerEvent<HTMLButtonElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };
  return (
    <button
      type="button"
      role="separator"
      aria-orientation="vertical"
      aria-label={t('resize_file_tree')}
      title={t('resize_file_tree')}
      aria-valuemin={MIN_FILE_TREE_WIDTH}
      aria-valuemax={MAX_FILE_TREE_WIDTH}
      aria-valuenow={Math.round(width)}
      className="absolute inset-y-0 left-0 z-30 w-1.5 cursor-col-resize touch-none select-none hover:bg-primary/30 focus-visible:bg-primary/30 focus-visible:outline-hidden"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        drag.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          width: widthAtHandle(event.currentTarget),
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.focus();
      }}
      onPointerMove={(event) => {
        const current = drag.current;
        if (!current || current.pointerId !== event.pointerId) return;
        onResize(
          clampFileTreeWidth(current.width + current.startX - event.clientX),
        );
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={() => {
        drag.current = null;
      }}
      onKeyDown={(event) => {
        const next =
          event.key === 'ArrowLeft'
            ? width + 12
            : event.key === 'ArrowRight'
              ? width - 12
              : event.key === 'Home'
                ? MIN_FILE_TREE_WIDTH
                : event.key === 'End'
                  ? MAX_FILE_TREE_WIDTH
                  : null;
        if (next === null) return;
        event.preventDefault();
        onResize(clampFileTreeWidth(next));
      }}
      onDoubleClick={() => onResize(DEFAULT_FILE_TREE_WIDTH)}
    />
  );
}
