import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import { scheduleInitialScrollPosition } from './chat-scroll-behavior';
import { rememberChatScroll, type ChatScrollMemory } from './chat-scroll-memory';
import {
  openingTranscriptPosition,
  TranscriptScrollController,
  type TranscriptScrollPosition,
  type TranscriptScrollSurface,
} from './transcript-scroll-controller';

/** Marks the element that holds the virtual rows (`data-transcript-rows` in ChatShell). */
export const TRANSCRIPT_ROWS_ATTRIBUTE = 'data-transcript-rows';
/** Present on the viewport while a (re)opened chat settles its position. */
export const TRANSCRIPT_RESTORING_ATTRIBUTE = 'data-transcript-restoring';

const UPWARD_KEYS = new Set(['ArrowUp', 'PageUp', 'Home']);
const DOWNWARD_KEYS = new Set(['ArrowDown', 'PageDown', 'End', ' ']);

type TranscriptVirtualizer = Virtualizer<HTMLDivElement, Element>;

/** This commit's rows, which the geometry reads when it is asked. */
type TranscriptRows = {
  keyIndex: ReadonlyMap<string, number>;
  rowKeys: readonly string[];
  virtualizer: TranscriptVirtualizer;
};

function updateRows(
  rows: TranscriptRows,
  keyIndex: ReadonlyMap<string, number>,
  rowKeys: readonly string[],
  virtualizer: TranscriptVirtualizer,
) {
  rows.keyIndex = keyIndex;
  rows.rowKeys = rowKeys;
  rows.virtualizer = virtualizer;
}

/** Geometry in the viewport's scroll coordinates, against the current rows. */
function transcriptGeometry(viewportId: string, rows: TranscriptRows) {
  const viewport = () => document.getElementById(viewportId) as HTMLDivElement | null;
  const rowsTop = (element: HTMLElement): number | null => {
    const rowsElement = element.querySelector(`[${TRANSCRIPT_ROWS_ATTRIBUTE}]`);
    if (!rowsElement) return null;
    return rowsElement.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
  };
  const contentBottom = (): number => {
    const element = viewport();
    const rowsElement = element?.querySelector(`[${TRANSCRIPT_ROWS_ATTRIBUTE}]`);
    if (!element || !rowsElement) return element?.scrollHeight ?? 0;
    const paddingBottom = Number.parseFloat(window.getComputedStyle(element).paddingBottom) || 0;
    return rowsElement.getBoundingClientRect().bottom - element.getBoundingClientRect().top
      + element.scrollTop + paddingBottom;
  };
  const rowTop = (key: string): number | null => {
    const element = viewport();
    const index = rows.keyIndex.get(key);
    if (!element || index === undefined) return null;
    const item = rows.virtualizer.measurementsCache[index];
    const top = rowsTop(element);
    return item && top !== null ? top + item.start : null;
  };
  return { viewport, rowsTop, rowTop, contentBottom };
}

type ViewportGeometry = ReturnType<typeof transcriptGeometry>;

/**
 * The controller's view of the viewport, read live on every access, and the
 * room element below the rows, attached by `TranscriptScroll.spacerRef`.
 */
function viewportSurface(geometry: ViewportGeometry): TranscriptScrollSurface & {
  attachSpacer: (element: HTMLDivElement | null) => void;
} {
  let spacerElement: HTMLDivElement | null = null;
  return {
    get scrollTop() { return geometry.viewport()?.scrollTop ?? 0; },
    get scrollHeight() { return geometry.viewport()?.scrollHeight ?? 0; },
    get clientHeight() { return geometry.viewport()?.clientHeight ?? 0; },
    scrollTo(top: number, behavior: ScrollBehavior) {
      geometry.viewport()?.scrollTo({ top, behavior });
    },
    rowTop: geometry.rowTop,
    contentBottom: geometry.contentBottom,
    setSpacer(height: number) {
      const spacer = spacerElement;
      if (!spacer) return;
      spacer.style.height = `${height}px`;
      spacer.hidden = height === 0;
    },
    attachSpacer(element) {
      spacerElement = element;
    },
  };
}

type UseTranscriptScrollOptions = {
  /** Scroll-memory key; `chatStreamKey(workspaceId, chatId)`. */
  memoryKey: string;
  viewportId: string;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  /** Transcript row keys in display order. */
  rowKeys: readonly string[];
  lastUserKey: string | null;
  userMessageCount: number;
  isStreaming: boolean;
  /** The viewport is mounted, hydrated and non-empty. */
  ready: boolean;
  /** Whether this conversation is currently shown (dock tabs hide others). */
  visible: boolean;
  /** What the previous visit left behind, recalled once at mount. */
  recalled: ChatScrollMemory | null;
};

/**
 * A key that scrolls this transcript: pressed inside it, or on the page body
 * (where focus lands after clicking text), never in an editor, a menu or a
 * dialog, and never as a shortcut.
 */
export function isTranscriptScrollKey(
  event: Pick<KeyboardEvent, 'key' | 'target' | 'defaultPrevented' | 'isComposing' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>,
  viewport: Pick<Element, 'contains'>,
  doc: Pick<Document, 'body' | 'documentElement'> = document,
  /** Whether keys left on the page scroll this transcript: the last press was in it. */
  pageKeysScrollHere = true,
): boolean {
  if (!UPWARD_KEYS.has(event.key) && !DOWNWARD_KEYS.has(event.key)) return false;
  if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  const target = event.target as (Node & { closest?: (selector: string) => Element | null }) | null;
  if (!target) return false;
  const onPage = target === doc.body || target === doc.documentElement;
  if (onPage ? !pageKeysScrollHere : !viewport.contains(target)) return false;
  return !target.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="menu"], [role="dialog"], [role="listbox"]');
}

/**
 * Grows the virtual rows container to contain its rendered rows. Rows are
 * absolutely positioned, so a row that outgrows the virtualizer's last
 * measurement does not extend the container until the virtualizer re-measures
 * on a later frame. Only ever grows: shrinking stays with the virtualizer.
 */
export function fitRowsContainer(rows: HTMLElement): void {
  const top = rows.getBoundingClientRect().top;
  let bottom = 0;
  for (const row of rows.children) {
    bottom = Math.max(bottom, row.getBoundingClientRect().bottom - top);
  }
  if (bottom > rows.getBoundingClientRect().height + 0.5) {
    rows.style.height = `${Math.ceil(bottom)}px`;
  }
}

export type TranscriptScroll = {
  /** Room below the rows that lets an anchored turn sit near the top. */
  spacerRef: (element: HTMLDivElement | null) => void;
  scrollToEnd: (options?: { behavior?: ScrollBehavior }) => void;
  /** The next user turn to appear is anchored even if the reader is away. */
  armTurnAnchor: () => void;
  /** The opening position is applied; the reader's scrolling is their own. */
  settled: boolean;
  /** Note where the reader is now, before rows are added above them. */
  captureNow: () => void;
};

export function useTranscriptScroll({
  memoryKey,
  viewportId,
  virtualizer,
  rowKeys,
  lastUserKey,
  userMessageCount,
  isStreaming,
  ready,
  visible,
  recalled,
}: UseTranscriptScrollOptions): TranscriptScroll {
  const keyIndex = useMemo(() => new Map(rowKeys.map((key, index) => [key, index])), [rowKeys]);
  // One rows object for every geometry: the controller keeps the first one.
  const [rows] = useState<TranscriptRows>(() => ({ keyIndex, rowKeys, virtualizer }));
  const isStreamingRef = useRef(isStreaming);
  // First of this hook's layout effects, so the ones below (and anything after
  // the commit) see this render's rows.
  useLayoutEffect(() => {
    updateRows(rows, keyIndex, rowKeys, virtualizer);
    isStreamingRef.current = isStreaming;
  });
  const lastUserKeyRef = useRef(lastUserKey);

  const geometry = useMemo(() => transcriptGeometry(viewportId, rows), [rows, viewportId]);

  const [{ controller, attachSpacer }] = useState(() => {
    const surface = viewportSurface(geometry);
    return { controller: new TranscriptScrollController(surface), attachSpacer: surface.attachSpacer };
  });

  const captureRef = useRef<TranscriptScrollPosition | null>(null);
  const initialAppliedRef = useRef(false);
  const [settled, setSettled] = useState(false);

  /** Where the reader is now, in terms that survive a remount. */
  const capture = useCallback((): TranscriptScrollPosition => {
    const element = geometry.viewport();
    if (controller.anchoredKey) {
      return { mode: 'anchored', anchorKey: controller.anchoredKey, scrollTop: element?.scrollTop ?? 0 };
    }
    if (controller.mode === 'follow' || controller.isAtEnd()) return { mode: 'follow' };
    const rowsTop = element ? geometry.rowsTop(element) : null;
    if (!element || rowsTop === null) return { mode: 'follow' };
    const scrollTop = element.scrollTop;
    const item = rows.virtualizer.getVirtualItemForOffset(Math.max(0, scrollTop - rowsTop));
    return {
      mode: 'free',
      // The row's message key, which restoring looks up (`rowTop`); a reply
      // streamed here can keep its streaming render key after it commits.
      anchorKey: item ? rows.rowKeys[item.index] ?? String(item.key) : null,
      anchorOffset: item ? scrollTop - (rowsTop + item.start) : 0,
      scrollTop,
    };
  }, [controller, geometry, rows]);

  const remember = useCallback(() => {
    if (!initialAppliedRef.current) return;
    const position = capture();
    captureRef.current = position;
    rememberChatScroll(memoryKey, {
      position,
      measurements: rows.virtualizer.takeSnapshot(),
    });
  }, [capture, memoryKey, rows]);

  // User intent and native scroll. Upward intent releases following; any
  // intent releases an anchored turn, since the reader is taking over.
  useEffect(() => {
    const element = ready ? geometry.viewport() : null;
    if (!element) return undefined;
    let captureFrame = 0;
    let touchY: number | null = null;
    const scheduleCapture = () => {
      if (captureFrame) return;
      captureFrame = requestAnimationFrame(() => {
        captureFrame = 0;
        if (initialAppliedRef.current) captureRef.current = capture();
      });
    };
    const onScroll = () => {
      controller.onScroll();
      scheduleCapture();
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0 || controller.mode === 'anchored') controller.releaseForUser({ gesture: true });
    };
    const onTouchStart = (event: TouchEvent) => {
      touchY = event.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY ?? null;
      // A finger moving down drags the content down, i.e. scrolls up.
      if (controller.mode === 'anchored' || (y !== null && touchY !== null && y > touchY)) {
        controller.releaseForUser({ gesture: true });
      }
      touchY = y;
    };
    // Heard on the document, as T3 Code does: clicking message text often
    // leaves focus on the page body, where the keys still scroll the
    // transcript but never reach it. Only the transcript last pressed in
    // scrolls, so a split pane beside it keeps following.
    let pressedHere = false;
    const onDocumentPointerDown = (event: PointerEvent) => {
      pressedHere = event.target instanceof Node && element.contains(event.target);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTranscriptScrollKey(event, element, document, pressedHere)) return;
      if (UPWARD_KEYS.has(event.key)) controller.releaseForUser({ gesture: true });
      else if (DOWNWARD_KEYS.has(event.key) && controller.mode === 'anchored') controller.releaseForUser({ gesture: true });
    };
    // Scrolling is not the only signal. Pressing on the rows (to select text,
    // open a link, expand a step) or selecting with the keyboard means the
    // reader is working with what is on screen: stop moving it.
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest(`[${TRANSCRIPT_ROWS_ATTRIBUTE}]`)) {
        controller.releaseForUser();
      }
    };
    const onSelectionChange = () => {
      const selection = document.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
      if (element.contains(selection.getRangeAt(0).commonAncestorContainer)) controller.releaseForUser();
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    element.addEventListener('wheel', onWheel, { passive: true });
    element.addEventListener('touchstart', onTouchStart, { passive: true });
    element.addEventListener('touchmove', onTouchMove, { passive: true });
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onDocumentPointerDown, { capture: true, passive: true });
    element.addEventListener('pointerdown', onPointerDown, { passive: true });
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      if (captureFrame) cancelAnimationFrame(captureFrame);
      element.removeEventListener('scroll', onScroll);
      element.removeEventListener('wheel', onWheel);
      element.removeEventListener('touchstart', onTouchStart);
      element.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onDocumentPointerDown, { capture: true });
      element.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [capture, controller, geometry, ready]);

  // Geometry changes: streamed growth, collapsed disclosures, window resize.
  // Corrected in the observer callback, which runs after layout and before
  // paint. Waiting a frame painted the uncorrected one first: new text sat
  // below the live edge, and a shrinking turn let the browser clamp the
  // view, nudging an anchored prompt down and back.
  //
  // The rows container's height is the virtualizer's total, which it only
  // updates on the animation frame after it re-measures a row. Until then a
  // growing reply spills into the viewport's bottom padding without making
  // the document taller, so there is nothing to scroll to: each new line sat
  // below the live edge for two frames, then the view jumped by its height.
  // Observing the rendered rows and growing the container to fit them right
  // away lets follow land in the frame the text does. The virtualizer later
  // writes the same height itself, and still owns shrinking.
  useEffect(() => {
    const element = ready ? geometry.viewport() : null;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const rows = element.querySelector<HTMLElement>(`[${TRANSCRIPT_ROWS_ATTRIBUTE}]`);
    const observer = new ResizeObserver(() => {
      if (!initialAppliedRef.current) return;
      if (rows) fitRowsContainer(rows);
      controller.layout();
    });
    observer.observe(element);
    if (!rows) return () => observer.disconnect();
    observer.observe(rows);
    for (const row of rows.children) observer.observe(row);
    const rowChanges = new MutationObserver((records) => {
      for (const record of records) {
        record.addedNodes.forEach((node) => {
          if (node instanceof Element) observer.observe(node);
        });
        record.removedNodes.forEach((node) => {
          if (node instanceof Element) observer.unobserve(node);
        });
      }
    });
    rowChanges.observe(rows, { childList: true });
    return () => {
      rowChanges.disconnect();
      observer.disconnect();
    };
  }, [controller, geometry, ready]);

  // Opening position: the remembered place, else the latest turn. A revisit
  // has its measured row sizes back, so it is applied before first paint; a
  // first visit still has estimates, so its transcript stays hidden while the
  // bounded settle window lets rows replace them.
  useLayoutEffect(() => {
    if (!ready || initialAppliedRef.current) return undefined;
    const element = geometry.viewport();
    let disposed = false;
    if (recalled) {
      controller.restore(recalled.position);
      // The provider applies its own opening position from a parent layout
      // effect, after this one. Re-apply once the commit finishes, still
      // before the first paint.
      queueMicrotask(() => {
        if (!disposed && !initialAppliedRef.current) controller.restore(recalled.position);
      });
    } else {
      element?.setAttribute(TRANSCRIPT_RESTORING_ATTRIBUTE, '');
    }
    const position = (): TranscriptScrollPosition => {
      if (recalled) return recalled.position;
      const current = geometry.viewport();
      const key = lastUserKeyRef.current;
      return openingTranscriptPosition({
        lastUserKey: key,
        lastUserTop: key ? geometry.rowTop(key) : null,
        scrollHeight: current?.scrollHeight ?? 0,
        clientHeight: current?.clientHeight ?? 0,
        isStreaming: isStreamingRef.current,
      });
    };
    // The rows this commit rendered are measured already: start on the
    // opening position now, so the settle window below only corrects what
    // later rendering (highlighting, images) changes.
    if (!recalled) controller.restore(position());
    const cancel = scheduleInitialScrollPosition({
      getViewport: geometry.viewport,
      apply: () => {
        controller.restore(position());
        return controller.mode !== 'follow' || controller.isAtEnd();
      },
      onSettled: () => {
        initialAppliedRef.current = true;
        geometry.viewport()?.removeAttribute(TRANSCRIPT_RESTORING_ATTRIBUTE);
        captureRef.current = capture();
        setSettled(true);
      },
    });
    return () => {
      disposed = true;
      cancel();
      element?.removeAttribute(TRANSCRIPT_RESTORING_ATTRIBUTE);
    };
  }, [capture, controller, geometry, ready, recalled]);

  // A new user turn at the end is anchored like shadcn's appended anchors:
  // always after a local send, otherwise only while the reader is on the
  // live edge. A re-keyed row (optimistic id → server id) keeps its anchor.
  const armedRef = useRef(false);
  const userCountRef = useRef(userMessageCount);
  useLayoutEffect(() => {
    const previousKey = lastUserKeyRef.current;
    const previousCount = userCountRef.current;
    lastUserKeyRef.current = lastUserKey;
    userCountRef.current = userMessageCount;
    if (!initialAppliedRef.current || !lastUserKey || lastUserKey === previousKey) return;
    if (userMessageCount > previousCount) {
      const armed = armedRef.current;
      armedRef.current = false;
      if (armed || controller.mode !== 'free') controller.anchorTurn(lastUserKey);
      return;
    }
    if (previousKey && controller.anchoredKey === previousKey) controller.anchorTurn(lastUserKey);
  }, [controller, lastUserKey, userMessageCount]);

  // Rows added or removed change the height before ResizeObserver reports
  // it; keep follow/anchor exact within the same frame.
  useLayoutEffect(() => {
    if (initialAppliedRef.current) controller.layout();
  }, [controller, rowKeys.length]);

  // Earlier turns paged in above: the reader stays on the row they were
  // reading, before the taller document paints.
  const firstKeyRef = useRef(rowKeys[0]);
  useLayoutEffect(() => {
    const previousFirst = firstKeyRef.current;
    firstKeyRef.current = rowKeys[0];
    if (!initialAppliedRef.current || !previousFirst || rowKeys[0] === previousFirst) return;
    if ((keyIndex.get(previousFirst) ?? 0) === 0) return;
    const position = captureRef.current;
    if (controller.mode === 'free' && position) controller.restore(position);
  }, [controller, keyIndex, rowKeys]);

  // Hidden dock tabs can lose their scroll offset; park and restore it.
  const wasVisibleRef = useRef(visible);
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!initialAppliedRef.current) return undefined;
    if (wasVisible && !visible) {
      remember();
      return undefined;
    }
    const position = captureRef.current;
    if (!wasVisible && visible && position) {
      const frame = requestAnimationFrame(() => controller.restore(position));
      return () => cancelAnimationFrame(frame);
    }
    return undefined;
  }, [controller, remember, visible]);

  // Park the position for the next visit. Layout cleanup runs before the
  // transcript's DOM is detached, so the geometry is still readable.
  const rememberRef = useRef(remember);
  useLayoutEffect(() => {
    rememberRef.current = remember;
  });
  useLayoutEffect(() => () => rememberRef.current(), []);

  return useMemo<TranscriptScroll>(() => ({
    spacerRef: attachSpacer,
    scrollToEnd: (options) => controller.scrollToEnd(options?.behavior ?? 'auto'),
    armTurnAnchor: () => {
      armedRef.current = true;
    },
    settled,
    captureNow: () => {
      // A hidden pane has no layout to read: keep the position it parked.
      if (!initialAppliedRef.current || !(geometry.viewport()?.clientHeight)) return;
      captureRef.current = capture();
    },
  }), [attachSpacer, capture, controller, geometry, settled]);
}
