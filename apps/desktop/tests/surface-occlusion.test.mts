import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';

/**
 * A native browser view is composited above the window, so app UI drawn over it
 * gets painted over instead of covering it — a dialog's buttons end up behind a
 * web page. The renderer has to notice and yield the space; these cover what
 * counts as "something is over the browser".
 *
 * jsdom computes no layout, so each element is given an explicit rect.
 */

type Rect = { left: number; top: number; width: number; height: number };

function rectOf({ left, top, width, height }: Rect): DOMRect {
  return {
    left, top, width, height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

/** Minimal DOM: an app root containing the anchor, plus portalled siblings. */
function setupDom() {
  const bodyChildren: HTMLElement[] = [];
  const anchor = { tagName: 'DIV' } as unknown as HTMLElement;

  const makeEl = (
    rect: Rect,
    opts: { contains?: boolean; display?: string; visibility?: string; opacity?: string } = {},
  ): HTMLElement => {
    const el = {
      tagName: 'DIV',
      contains: () => opts.contains === true,
      getBoundingClientRect: () => rectOf(rect),
      __style: {
        display: opts.display ?? 'block',
        visibility: opts.visibility ?? 'visible',
        opacity: opts.opacity ?? '1',
      },
    } as unknown as HTMLElement;
    return el;
  };

  (globalThis as Record<string, unknown>).HTMLElement = class {} as unknown as typeof HTMLElement;
  const isHtml = (v: unknown): boolean => typeof v === 'object' && v !== null && 'getBoundingClientRect' in v;

  (globalThis as Record<string, unknown>).document = {
    body: { get children() { return bodyChildren; } },
  };
  (globalThis as Record<string, unknown>).window = {
    getComputedStyle: (el: { __style: Record<string, string> }) => el.__style,
  };

  return { anchor, bodyChildren, makeEl, isHtml };
}

let dom: ReturnType<typeof setupDom>;
let registerInlineSurfaceOverlay: (element: HTMLElement) => () => void;
let isAnchorObscured: (anchor: HTMLElement, rect: DOMRect) => boolean;

beforeEach(async () => {
  dom = setupDom();
  // Re-import per test so the module reads the stubbed globals.
  const mod = await import(
    `../src/renderer/src/features/browser/lib/surface-occlusion.ts?t=${Date.now()}${Math.random()}`
  );
  isAnchorObscured = mod.isAnchorObscured;
  registerInlineSurfaceOverlay = mod.registerInlineSurfaceOverlay;
  // The module narrows with `instanceof HTMLElement`; make the stubs pass.
  Object.setPrototypeOf(dom.makeEl({ left: 0, top: 0, width: 0, height: 0 }), null);
});

const ANCHOR_RECT = rectOf({ left: 100, top: 100, width: 400, height: 300 });

test('an overlapping portalled overlay obscures the anchor', () => {
  const { anchor, bodyChildren, makeEl } = dom;
  // A dialog centred over the browser area.
  const dialog = makeEl({ left: 200, top: 150, width: 300, height: 200 });
  Object.setPrototypeOf(dialog, (globalThis as any).HTMLElement.prototype);
  bodyChildren.push(dialog);

  assert.equal(isAnchorObscured(anchor, ANCHOR_RECT), true);
});

test('a portalled overlay elsewhere on screen does not obscure it', () => {
  const { anchor, bodyChildren, makeEl } = dom;
  // A toast in the far corner, nowhere near the browser.
  const toast = makeEl({ left: 900, top: 900, width: 200, height: 80 });
  Object.setPrototypeOf(toast, (globalThis as any).HTMLElement.prototype);
  bodyChildren.push(toast);

  assert.equal(isAnchorObscured(anchor, ANCHOR_RECT), false);
});

test('the app subtree the anchor lives in is never treated as an overlay', () => {
  const { anchor, bodyChildren, makeEl } = dom;
  // The app root covers the whole window and contains the anchor. Counting it
  // would hide the browser permanently.
  const appRoot = makeEl({ left: 0, top: 0, width: 1440, height: 900 }, { contains: true });
  Object.setPrototypeOf(appRoot, (globalThis as any).HTMLElement.prototype);
  bodyChildren.push(appRoot);

  assert.equal(isAnchorObscured(anchor, ANCHOR_RECT), false);
});

test('an overlay clipping only the edge still obscures', () => {
  const { anchor, bodyChildren, makeEl } = dom;
  // A dropdown hanging over the top edge: the page would paint over the menu.
  const dropdown = makeEl({ left: 100, top: 60, width: 200, height: 50 });
  Object.setPrototypeOf(dropdown, (globalThis as any).HTMLElement.prototype);
  bodyChildren.push(dropdown);

  assert.equal(isAnchorObscured(anchor, ANCHOR_RECT), true);
});

test('overlays that cannot paint are ignored', () => {
  const { anchor, bodyChildren, makeEl } = dom;
  const HTMLEl = (globalThis as any).HTMLElement.prototype;
  // Radix keeps nodes mounted through exit animations, and portal roots sit
  // empty between uses; none of these are covering anything.
  for (const opts of [{ display: 'none' }, { visibility: 'hidden' }, { opacity: '0' }]) {
    const el = makeEl({ left: 200, top: 150, width: 300, height: 200 }, opts);
    Object.setPrototypeOf(el, HTMLEl);
    bodyChildren.push(el);
  }
  const empty = makeEl({ left: 0, top: 0, width: 0, height: 0 });
  Object.setPrototypeOf(empty, HTMLEl);
  bodyChildren.push(empty);

  assert.equal(isAnchorObscured(anchor, ANCHOR_RECT), false);
});

test('a full-screen modal backdrop obscures', () => {
  const { anchor, bodyChildren, makeEl } = dom;
  // `fixed inset-0` dimming layer: the page must not keep painting at full
  // brightness through it.
  const backdrop = makeEl({ left: 0, top: 0, width: 1440, height: 900 });
  Object.setPrototypeOf(backdrop, (globalThis as any).HTMLElement.prototype);
  bodyChildren.push(backdrop);

  assert.equal(isAnchorObscured(anchor, ANCHOR_RECT), true);
});

test('an inline sidebar obscures native content only while registered and overlapping', () => {
  const overlay = dom.makeEl({ left: 350, top: 100, width: 280, height: 500 });
  Object.setPrototypeOf(overlay, (globalThis as any).HTMLElement.prototype);
  const unregister = registerInlineSurfaceOverlay(overlay);
  assert.equal(isAnchorObscured(dom.anchor, ANCHOR_RECT), true);
  assert.equal(isAnchorObscured(dom.anchor, rectOf({ left: 0, top: 0, width: 100, height: 100 })), false);
  unregister();
  assert.equal(isAnchorObscured(dom.anchor, ANCHOR_RECT), false);
});

test('a Base UI portal wrapper measures nothing, but its fixed overlays still obscure', () => {
  const { anchor, bodyChildren, makeEl } = dom;
  const HTML = (globalThis as unknown as { HTMLElement: { prototype: object } }).HTMLElement.prototype;
  // Base UI's portal is a zero-size div; the backdrop and popup inside it are
  // fixed-positioned and are what cover the page.
  const popup = makeEl({ left: 200, top: 150, width: 300, height: 200 });
  Object.setPrototypeOf(popup, HTML);
  const portal = makeEl({ left: 0, top: 0, width: 0, height: 0 });
  Object.setPrototypeOf(portal, HTML);
  Object.defineProperty(portal, 'children', { value: [popup] });
  bodyChildren.push(portal);
  assert.equal(isAnchorObscured(anchor, ANCHOR_RECT), true);
});

test('a portal wrapper whose overlays cannot paint, or have none, does not obscure', () => {
  const { anchor, bodyChildren, makeEl } = dom;
  const HTML = (globalThis as unknown as { HTMLElement: { prototype: object } }).HTMLElement.prototype;
  const fading = makeEl({ left: 200, top: 150, width: 300, height: 200 }, { opacity: '0' });
  Object.setPrototypeOf(fading, HTML);
  const portal = makeEl({ left: 0, top: 0, width: 0, height: 0 });
  Object.setPrototypeOf(portal, HTML);
  Object.defineProperty(portal, 'children', { value: [fading] });
  const empty = makeEl({ left: 0, top: 0, width: 0, height: 0 });
  Object.setPrototypeOf(empty, HTML);
  Object.defineProperty(empty, 'children', { value: [] });
  bodyChildren.push(portal, empty);
  assert.equal(isAnchorObscured(anchor, ANCHOR_RECT), false);
});
