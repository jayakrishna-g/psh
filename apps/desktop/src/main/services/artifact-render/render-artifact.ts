/**
 * How an artifact is rendered for the agent to check its own work.
 *
 * The runtime's `view_artifact` tool sends the artifact here through the
 * hidden desktop MCP tool `artifact_render`. We draw its capture page (see
 * `cairnly-runtime-bindings/artifact` `capture.ts`) in a surface that runs the
 * same sandbox page as the Artifacts panel, wait for it to mount and settle,
 * size the surface to what it drew, and hand back what the probe found plus,
 * when the model can see images, a screenshot.
 *
 * The runtime's `preview_html` tool uses the same flow with kind `inline`:
 * a page meant for `show_html`, drawn with the inline bootstrap (theme, design
 * kit, `cairnly.*`) on the chat's background, measured at the reply column's
 * widths so `show_html` can hold the right height before the page loads.
 *
 * The flow only talks to an `ArtifactRenderSurface`, so it is tested with a
 * fake one; `ArtifactRenderService` provides the real, offscreen one.
 */

import {
  ARTIFACT_MIN_FONT_PX,
  ARTIFACT_PROBE_SCRIPT,
  artifactPage,
  isArtifactAssetPath,
  type ArtifactOutlineEntry,
  type ArtifactProbeInspection,
  type ArtifactProbeSize,
  type ArtifactProbeState,
  type ArtifactRenderIssue,
} from 'cairnly-runtime-bindings/artifact';

import { INLINE_HTML_PREVIEW_THEMES, injectInlineHtmlBootstrap } from 'cairnly-runtime-bindings/inline-html';

import { isRecord } from '../../../shared/object-guards.js';
import { sleep, throwIfAborted } from '../../../shared/async.js';

export const RENDERABLE_ARTIFACT_KINDS = ['html', 'react', 'slides', 'poster', 'inline'] as const;
export type RenderableArtifactKind = (typeof RENDERABLE_ARTIFACT_KINDS)[number];

export type ArtifactRenderRequest = {
  kind: RenderableArtifactKind;
  title: string;
  content: string;
  /** Slides: one slide (1-based) at full size instead of the overview sheet. */
  slide?: number;
  /** Pages (`react`, `html`): the window width in CSS pixels. */
  width?: number;
  /** Capture a screenshot (only worth it when the model can see images). */
  image: boolean;
  /** List the text elements and where they sit (for models that cannot). */
  outline: boolean;
  /** Its images and fonts as `data:` URLs, by the `assets/…` path it references them by. */
  assets?: Record<string, string>;
  /** Inline pages: the colour mode to draw them in. */
  appearance?: 'light' | 'dark';
};

export type ArtifactRenderReport = {
  /** `error`: the page's error box is showing; `timeout`: it never finished mounting. */
  status: 'rendered' | 'error' | 'timeout';
  error: string | null;
  /** The drawn area in CSS pixels: the canvas, the overview sheet, or the page. */
  size: { width: number; height: number };
  canvases: ArtifactProbeInspection['canvases'];
  issues: ArtifactRenderIssue[];
  outline: ArtifactOutlineEntry[];
  consoleErrors: string[];
  elapsedMs: number;
  /** Inline pages: the content height at the requested width, as the reply's frame measures it. */
  contentHeight?: number;
  /** Inline pages: [width, content height] across the reply column's widths. */
  heights?: Array<[number, number]>;
};

export type ArtifactScreenshot = { dataUrl: string; width: number; height: number };

export type ArtifactRenderResult = {
  report: ArtifactRenderReport;
  screenshot?: ArtifactScreenshot;
};

/** A page the flow can draw in. */
export interface ArtifactRenderSurface {
  /**
   * Open the artifact sandbox page at this size (CSS pixels). `background`
   * (`#rrggbb`) is what shows where the page paints nothing; white without it.
   */
  open(width: number, height: number, background?: string): Promise<void>;
  /** Replace the sandbox page with `html`, as the sandbox's own render message does. */
  write(html: string): Promise<void>;
  evaluate<T>(script: string): Promise<T>;
  resize(width: number, height: number): Promise<void>;
  /** A JPEG of the whole surface, scaled so neither side exceeds `maxEdge`. */
  capture(maxEdge: number): Promise<ArtifactScreenshot>;
  /** Errors the page logged to its console so far. */
  consoleErrors(): string[];
  close(): void;
}

export type RenderTiming = {
  /** Longest wait for the artifact to mount and settle. */
  mountBudgetMs: number;
  /** How long the DOM must stay unchanged to count as settled. */
  quietMs: number;
  pollMs: number;
  now: () => number;
};

const DEFAULT_TIMING: RenderTiming = {
  // The runtime gives one desktop tool call 30 s; leave room for the capture.
  mountBudgetMs: 20_000,
  quietMs: 400,
  pollMs: 200,
  now: () => Date.now(),
};

/** Long edge of the screenshot: what vision models read without downscaling further. */
export const SCREENSHOT_MAX_EDGE = 1568;
const DEFAULT_PAGE_WIDTH = 1280;
const DEFAULT_PAGE_HEIGHT = 800;
const MAX_SURFACE_EDGE = 4096;
const MAX_PAGE_HEIGHT = 3000;
/** The reply column's width on a typical window, and its range (narrow window to wide). */
export const INLINE_PREVIEW_WIDTH = 760;
export const INLINE_PREVIEW_WIDTHS = [360, 480, 640, 760, 900] as const;
// What the reply's frame measures (cairnly-runtime-bindings inline bootstrap).
const CONTENT_HEIGHT_SCRIPT =
  '(function(){var r=document.documentElement;return Math.ceil(r.scrollHeight>r.clientHeight?r.scrollHeight:r.getBoundingClientRect().height);})()';
// Two frames, so resize callbacks and the layout they cause have run.
const NEXT_FRAMES_SCRIPT =
  'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))';
// The runtime's desktop MCP client gives a call 30 s (`DESKTOP_MCP_TIMEOUT_SECONDS`):
// an inline preview mounts within 16 s (a chart library on a slow CDN can
// take a while), finishes measuring by 24 s after it started (measuring gets
// what is left, down to one read per width)
// started, and leaves the rest for the probe and the capture.
const INLINE_MOUNT_BUDGET_MS = 16_000;
const INLINE_MEASURE_DEADLINE_MS = 24_000;
// Most a single resize may wait to settle, within that deadline.
const INLINE_SETTLE_BUDGET_MS = 1_500;

export async function renderArtifact(
  surface: ArtifactRenderSurface,
  request: ArtifactRenderRequest,
  signal: AbortSignal,
  timing: RenderTiming = DEFAULT_TIMING,
): Promise<ArtifactRenderResult> {
  const startedAt = timing.now();
  const page = request.kind === 'inline'
    ? injectInlineHtmlBootstrap(request.content, INLINE_HTML_PREVIEW_THEMES[request.appearance ?? 'dark'])
    : artifactPage(request.kind, request.content, request.title, {
      capture: request.kind === 'slides' && request.slide !== undefined ? { slide: request.slide } : {},
      assets: request.assets,
    });
  if (page === null) {
    throw new Error(`A ${request.kind} artifact does not render as a page.`);
  }

  const initial = initialSize(request);
  // An inline page sits on the chat's background, which shows through
  // wherever the page paints nothing; a page's own root paint stays its own.
  const backdrop = request.kind === 'inline'
    ? INLINE_HTML_PREVIEW_THEMES[request.appearance ?? 'dark'].variables['--background']
    : undefined;
  await surface.open(initial.width, initial.height, backdrop);
  throwIfAborted(signal);
  await surface.write(page);
  await surface.evaluate(ARTIFACT_PROBE_SCRIPT);

  const inline = request.kind === 'inline';
  const settled = await waitForSettled(
    surface,
    signal,
    timing,
    inline ? Math.min(timing.mountBudgetMs, INLINE_MOUNT_BUDGET_MS) : timing.mountBudgetMs,
    true,
  );
  // Each resize's settling is capped so the whole preview fits the call.
  const settleBudget = () =>
    Math.min(INLINE_SETTLE_BUDGET_MS, Math.max(0, startedAt + INLINE_MEASURE_DEADLINE_MS - timing.now()));
  const measured = inline ? await measureInline(surface, signal, timing, request, settleBudget) : undefined;
  const drawn = await surface.evaluate<ArtifactProbeSize>('window.__cairnlyProbe.size()');
  const size = measured ? measured.size : fitSize(drawn, request);
  if (measured) {
    // Measuring left the window at another size: always put it back, then let
    // the page lay out again before the probe and the screenshot.
    await surface.resize(size.width, size.height);
    await settleAfterResize(surface, signal, timing, settleBudget());
  } else if (size.width !== initial.width || size.height !== initial.height) {
    await surface.resize(size.width, size.height);
    // Layout follows the new size (responsive charts re-measure); let it settle again.
    await waitForSettled(surface, signal, timing, 3_000, false);
  }

  const kindFloor = ARTIFACT_MIN_FONT_PX[request.kind === 'inline' ? 'html' : request.kind];
  const inspection = await surface.evaluate<ArtifactProbeInspection>(
    `window.__cairnlyProbe.inspect(${JSON.stringify({
      minFontPx: kindFloor,
      outline: request.outline,
      ...(backdrop ? { backdrop: hexToRgb(backdrop) } : {}),
    })})`,
  );
  const final = await surface.evaluate<ArtifactProbeState>('window.__cairnlyProbe.state()');
  const error = final.error ?? settled.error;
  // Everything after the wait (an inline page's heights, any kind's size) is
  // measured from what had mounted by then, so a page that mounts later is a
  // timeout even if it shows now: its numbers and its capture would be stale.
  const status = error ? 'error' : settled.mounted ? 'rendered' : 'timeout';

  let screenshot: ArtifactScreenshot | undefined;
  if (request.image && status !== 'timeout') {
    throwIfAborted(signal);
    screenshot = await surface.capture(SCREENSHOT_MAX_EDGE);
  }

  return {
    report: {
      status,
      error,
      // An inline page was last measured at another width: report the one it was drawn at.
      size: measured ? measured.size : { width: drawn.width, height: drawn.height },
      canvases: inspection.canvases,
      issues: inspection.issues,
      outline: inspection.outline,
      consoleErrors: surface.consoleErrors(),
      elapsedMs: timing.now() - startedAt,
      ...(measured ? { contentHeight: measured.contentHeight, heights: measured.heights } : {}),
    },
    screenshot,
  };
}

/**
 * Poll until the artifact has mounted (or shows its error box), the DOM has
 * stopped changing and the fonts are in. Returns the last state; `mounted`
 * stays false when the budget ran out first.
 */
async function waitForSettled(
  surface: ArtifactRenderSurface,
  signal: AbortSignal,
  timing: RenderTiming,
  budgetMs: number,
  requireMount: boolean,
): Promise<ArtifactProbeState> {
  const deadline = timing.now() + budgetMs;
  for (;;) {
    throwIfAborted(signal);
    const state = await surface.evaluate<ArtifactProbeState>('window.__cairnlyProbe.state()');
    const ready = !requireMount || state.mounted || state.error !== null;
    if (ready && state.quietMs >= timing.quietMs && state.fontsLoaded) return state;
    if (timing.now() >= deadline) return state;
    await sleep(timing.pollMs, signal);
  }
}

/**
 * An inline page's content height at each of the reply column's widths, and
 * the surface size that shows all of it at the requested width. The window is
 * kept short while measuring, so a page shorter than the window is measured,
 * not the window.
 */
async function measureInline(
  surface: ArtifactRenderSurface,
  signal: AbortSignal,
  timing: RenderTiming,
  request: ArtifactRenderRequest,
  settleBudget: () => number,
): Promise<{ size: { width: number; height: number }; contentHeight: number; heights: Array<[number, number]> }> {
  const width = request.width ?? INLINE_PREVIEW_WIDTH;
  const heights: Array<[number, number]> = [];
  for (const columnWidth of new Set([...INLINE_PREVIEW_WIDTHS, width])) {
    throwIfAborted(signal);
    await surface.resize(columnWidth, 100);
    heights.push([columnWidth, await settleAfterResize(surface, signal, timing, settleBudget())]);
  }
  heights.sort((left, right) => left[0] - right[0]);
  const contentHeight = heights.find(([columnWidth]) => columnWidth === width)?.[1] ?? 0;
  return {
    size: { width, height: clamp(contentHeight, 24, MAX_PAGE_HEIGHT) },
    contentHeight,
    heights: heights.filter(([columnWidth]) => (INLINE_PREVIEW_WIDTHS as readonly number[]).includes(columnWidth)),
  };
}

/**
 * Wait out a resize: the page's content height must hold still for a fresh
 * quiet interval counted from the resize (the probe's own quiet time tracks
 * DOM changes, which a debounced resize handler or a ResizeObserver-driven
 * chart has not made yet), with frames rendered in between, and its DOM and
 * fonts must be settled. Returns the height it settled at, or the last one
 * read when the budget runs out.
 */
async function settleAfterResize(
  surface: ArtifactRenderSurface,
  signal: AbortSignal,
  timing: RenderTiming,
  budgetMs: number,
): Promise<number> {
  const deadline = timing.now() + budgetMs;
  let height = await surface.evaluate<number>(CONTENT_HEIGHT_SCRIPT);
  let stableSince = timing.now();
  for (;;) {
    throwIfAborted(signal);
    await sleep(timing.pollMs, signal);
    await surface.evaluate(NEXT_FRAMES_SCRIPT);
    const next = await surface.evaluate<number>(CONTENT_HEIGHT_SCRIPT);
    if (next !== height) {
      height = next;
      stableSince = timing.now();
    } else if (timing.now() - stableSince >= timing.quietMs) {
      const state = await surface.evaluate<ArtifactProbeState>('window.__cairnlyProbe.state()');
      if (state.quietMs >= timing.quietMs && state.fontsLoaded) return height;
    }
    if (timing.now() >= deadline) return height;
  }
}

function initialSize(request: ArtifactRenderRequest): { width: number; height: number } {
  if (request.kind === 'slides') {
    return request.slide !== undefined ? { width: 1920, height: 1080 } : { width: 1600, height: 900 };
  }
  if (request.kind === 'poster') return { width: 1280, height: 1280 };
  if (request.kind === 'inline') return { width: request.width ?? INLINE_PREVIEW_WIDTH, height: 600 };
  return { width: request.width ?? DEFAULT_PAGE_WIDTH, height: DEFAULT_PAGE_HEIGHT };
}

/** The surface size that shows everything drawn, within what a surface can hold. */
function fitSize(drawn: ArtifactProbeSize, request: ArtifactRenderRequest): { width: number; height: number } {
  if (!drawn.fixed) {
    return {
      width: request.width ?? DEFAULT_PAGE_WIDTH,
      height: clamp(drawn.height, DEFAULT_PAGE_HEIGHT, MAX_PAGE_HEIGHT),
    };
  }
  return {
    width: clamp(drawn.width, 320, MAX_SURFACE_EDGE),
    height: clamp(drawn.height, 200, MAX_SURFACE_EDGE),
  };
}

/** `#rrggbb` as the `rgb(…)` the probe reads. */
function hexToRgb(hex: string): string {
  const value = Number.parseInt(hex.replace('#', ''), 16);
  return `rgb(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255})`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Validate the tool input the runtime sent. */
export function parseArtifactRenderRequest(input: unknown): ArtifactRenderRequest {
  if (!isRecord(input)) throw new Error('artifact_render expects an object.');
  const { kind, title, content, slide, width, image, outline, assets, appearance } = input;
  if (typeof kind !== 'string' || !(RENDERABLE_ARTIFACT_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`Only ${RENDERABLE_ARTIFACT_KINDS.join(', ')} artifacts render as pages.`);
  }
  if (typeof content !== 'string' || !content.trim()) throw new Error('The artifact is empty.');
  if (slide !== undefined && (!Number.isInteger(slide) || (slide as number) < 1)) {
    throw new Error('`slide` is a slide number, starting at 1.');
  }
  if (width !== undefined && (!Number.isInteger(width) || (width as number) < 320 || (width as number) > 2560)) {
    throw new Error('`width` is a window width between 320 and 2560 pixels.');
  }
  if (appearance !== undefined && appearance !== 'light' && appearance !== 'dark') {
    throw new Error('`appearance` is light or dark.');
  }
  return {
    kind: kind as RenderableArtifactKind,
    title: typeof title === 'string' && title.trim() ? title : 'Artifact',
    content,
    slide: slide as number | undefined,
    width: width as number | undefined,
    image: image !== false,
    outline: outline === true,
    assets: renderAssets(assets),
    ...(appearance === undefined ? {} : { appearance: appearance as 'light' | 'dark' }),
  };
}

/** The assets the runtime sent: `data:` URLs under `assets/…` paths; anything else is dropped. */
function renderAssets(input: unknown): Record<string, string> | undefined {
  if (!isRecord(input)) return undefined;
  const assets = Object.fromEntries(
    Object.entries(input).filter(
      (entry): entry is [string, string] =>
        isArtifactAssetPath(entry[0]) && typeof entry[1] === 'string' && entry[1].startsWith('data:'),
    ),
  );
  return Object.keys(assets).length > 0 ? assets : undefined;
}
