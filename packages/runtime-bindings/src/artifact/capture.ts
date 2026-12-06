/**
 * Render checks: how an artifact is drawn when the agent looks at its own work
 * (Desktop's hidden `artifact_render` tool), and the probe that reads the result.
 *
 * A capture page draws what people see without the viewer around it: a poster,
 * or one slide, on a canvas at its real size, or every slide of a deck on one
 * overview sheet. Each canvas is a `[data-cairnly-canvas]` element carrying its
 * slide number and its scale on the sheet, and every element carries the line
 * of its JSX (`data-cairnly-src`), so whatever the probe finds points at the code
 * to change.
 *
 * The probe is plain JavaScript the host runs in the page after writing it:
 * `state()` says whether the artifact has mounted and settled, `size()` what
 * to capture, and `inspect()` what is wrong with the result: render errors,
 * text outside its canvas or cut off by its box, text too small for the
 * canvas, text on top of other text or under a shape, a panel of text partly
 * hidden under a shape, text without enough contrast against what is behind
 * it, a canvas whose content leaves its lower part empty, and pages wider
 * than the window.
 */

export type ArtifactCapture = {
	/** Slides only: draw this slide (1-based) at full size instead of the overview sheet. */
	slide?: number;
};

/** One problem the probe found, located by slide and source line where it can be. */
export type ArtifactRenderIssue = {
	type:
		| 'blank'
		| 'outside-canvas'
		| 'clipped-text'
		| 'truncated-text'
		| 'small-text'
		| 'overlapping-text'
		| 'covered-text'
		| 'low-contrast'
		| 'mixed-background'
		| 'covered-box'
		| 'empty-space'
		| 'orphan'
		| 'page-overflow';
	slide?: number;
	/** Line of the JSX that made the element, when the page stamps source lines. */
	line?: number;
	/** The element, as `tag#id`. */
	element: string;
	/** The start of its text. */
	text?: string;
	/** What is wrong, in a phrase that follows the element ("runs 40px past the right edge"). */
	detail: string;
	/** How many elements share this finding, when it is more than one (`text` lists the first few). */
	count?: number;
};

/** A text element and where it sits, for models that cannot see the screenshot. */
export type ArtifactOutlineEntry = {
	slide?: number;
	line?: number;
	text: string;
	/** Position and size in canvas (or page) pixels. */
	x: number;
	y: number;
	width: number;
	height: number;
	fontSize: number;
	fontWeight: number;
	color: string;
};

export type ArtifactProbeState = {
	/** The page's error box, `title: message`, or null. */
	error: string | null;
	mounted: boolean;
	/** How long the DOM has been unchanged. */
	quietMs: number;
	fontsLoaded: boolean;
};

export type ArtifactProbeSize = { width: number; height: number; fixed: boolean };

export type ArtifactProbeInspection = {
	canvases: { slide?: number; width: number; height: number }[];
	issues: ArtifactRenderIssue[];
	outline: ArtifactOutlineEntry[];
};

export type ArtifactProbeOptions = {
	/** Text below this many CSS pixels is reported. */
	minFontPx: number;
	/** Also list the text elements and where they sit. */
	outline: boolean;
	/**
	 * What shows through where the page paints nothing, as `rgb(…)`: the chat
	 * background behind an inline page. White when absent, as in a browser.
	 */
	backdrop?: string;
};

/**
 * Text below these sizes (CSS pixels at real size) cannot be read where each
 * kind is seen. A net for mistakes, not a target: the agent chooses its own
 * type scale for the audience and the canvas.
 */
export const ARTIFACT_MIN_FONT_PX: Readonly<Record<'slides' | 'poster' | 'react' | 'html', number>> = {
	slides: 18,
	poster: 18,
	react: 12,
	html: 12,
};

/** How the overview sheet lays out a deck: columns by deck size, a fixed sheet width. */
export const CAPTURE_SHEET_WIDTH = 1600;

/** Styles for module capture pages: real-size canvases, no viewer backdrop. */
export const CAPTURE_STYLE = `
  html, body { background: #0b0d12; }
  [data-cairnly-canvas] { position: relative; overflow: hidden; background: #fff; transform-origin: 0 0; }
  .cairnly-sheet { display: grid; gap: 48px 24px; padding: 56px 24px 24px; width: max-content; }
  .cairnly-sheet-cell { position: relative; }
  .cairnly-sheet-label { position: absolute; left: 0; top: -34px; font: 600 22px/1 ui-sans-serif, system-ui, sans-serif; color: #9ca3af; }
`;

/**
 * Plain JavaScript for the capture page's mount code, after `React` and `h`
 * are in scope: `Canvas` draws children on one canvas, `Sheet` lays canvases
 * out in a grid with their slide numbers.
 */
export const CAPTURE_CANVAS_SCRIPT = `
  function Canvas({ width, height, slide, scale = 1, children }) {
    return h('div', {
      'data-cairnly-canvas': '',
      'data-cairnly-slide': slide,
      'data-cairnly-scale': scale,
      style: { width, height, transform: scale === 1 ? undefined : 'scale(' + scale + ')' },
    }, children);
  }
  function Sheet({ width, height, items }) {
    const columns = items.length <= 4 ? 2 : items.length <= 9 ? 3 : 4;
    const cell = Math.floor((${CAPTURE_SHEET_WIDTH} - 48 - (columns - 1) * 24) / columns);
    const scale = cell / width;
    return h('div', { className: 'cairnly-sheet', style: { gridTemplateColumns: 'repeat(' + columns + ', ' + cell + 'px)' } },
      items.map((item, index) => h('div', {
        key: index,
        className: 'cairnly-sheet-cell',
        style: { width: cell, height: Math.round(height * scale) },
      },
        h('span', { className: 'cairnly-sheet-label', 'data-cairnly-chrome': '' }, String(index + 1)),
        h(Canvas, { width, height, slide: index + 1, scale }, item))));
  }
`;

/**
 * The probe, as a classic script that installs `window.__cairnlyProbe` once. Runs
 * in the artifact's page, so it is plain ES2020 with no imports.
 */
export const ARTIFACT_PROBE_SCRIPT = String.raw`(() => {
  if (window.__cairnlyProbe) return;
  let lastChange = performance.now();
  new MutationObserver(() => { lastChange = performance.now(); })
    .observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });

  const SKIP = new Set(['script', 'style', 'noscript', 'template', 'title']);
  const SHAPES = new Set(['circle', 'rect', 'path', 'ellipse', 'polygon', 'polyline']);
  const MEDIA = new Set(['img', 'canvas', 'video', 'iframe', 'image', 'picture']);

  function errorText() {
    const box = document.getElementById('cairnly-artifact-error');
    if (!box) return null;
    const title = box.querySelector('strong');
    const heading = title ? title.textContent : '';
    return heading ? heading + ': ' + box.textContent.slice(heading.length) : box.textContent;
  }

  function state() {
    const root = document.getElementById('root');
    const modulePage = document.documentElement.hasAttribute('data-cairnly-capture');
    return {
      error: errorText(),
      mounted: modulePage ? Boolean(root && root.childElementCount > 0) : document.readyState === 'complete',
      quietMs: Math.round(performance.now() - lastChange),
      fontsLoaded: document.fonts.status === 'loaded',
    };
  }

  // Fixed canvases: exactly what they (and an error box) cover, whatever the
  // window. Pages: the window's width and the page's full height.
  function size() {
    const page = document.documentElement;
    const body = document.body;
    const drawn = document.querySelectorAll('.cairnly-sheet, [data-cairnly-canvas], #cairnly-artifact-error');
    if (document.querySelector('[data-cairnly-canvas]')) {
      let right = 0;
      let bottom = 0;
      for (const el of drawn) {
        const r = el.getBoundingClientRect();
        right = Math.max(right, r.right + window.scrollX + parseFloat(getComputedStyle(el).marginRight));
        bottom = Math.max(bottom, r.bottom + window.scrollY + parseFloat(getComputedStyle(el).marginBottom));
      }
      return { width: Math.ceil(right), height: Math.ceil(bottom), fixed: true };
    }
    return { width: window.innerWidth, height: Math.ceil(Math.max(page.scrollHeight, body ? body.scrollHeight : 0)), fixed: false };
  }

  // ---- geometry and colour ----

  const round = (n) => Math.round(n);
  function union(boxes) {
    const x = Math.min(...boxes.map((b) => b.x));
    const y = Math.min(...boxes.map((b) => b.y));
    return { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) - x, h: Math.max(...boxes.map((b) => b.y + b.h)) - y };
  }
  function intersection(a, b) {
    const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return w > 0 && h > 0 ? w * h : 0;
  }
  function parseColor(value) {
    const m = /rgba?\(([^)]+)\)/.exec(value || '');
    if (!m) return null;
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
  }
  function over(top, bottom) {
    const a = top[3] + bottom[3] * (1 - top[3]);
    if (a === 0) return [0, 0, 0, 0];
    const mix = (i) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a;
    return [mix(0), mix(1), mix(2), a];
  }
  function luminance(c) {
    const channel = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2]);
  }
  function contrast(a, b) {
    const la = luminance(a);
    const lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }
  function hex(c) {
    return '#' + c.slice(0, 3).map((v) => round(v).toString(16).padStart(2, '0')).join('');
  }

  // ---- describing elements ----

  function sourceLine(el) {
    const stamped = el.closest('[data-cairnly-src]');
    return stamped ? Number(stamped.getAttribute('data-cairnly-src')) : undefined;
  }
  function tagOf(el) {
    return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '');
  }
  function snippet(text, max) {
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
  }
  function named(el) {
    const line = sourceLine(el);
    return '<' + tagOf(el) + '>' + (line ? ' (line ' + line + ')' : '');
  }

  // ---- what is painted where ----

  // A layer's own paint at a point: a colour, 'image' (gradients, pictures:
  // colour unknown), or null for a transparent layer.
  function paintOf(el) {
    const tag = el.tagName.toLowerCase();
    const style = getComputedStyle(el);
    const opacity = Number(style.opacity);
    if (MEDIA.has(tag)) return 'image';
    if (SHAPES.has(tag)) {
      if (style.fill.startsWith('url(')) return 'image';
      const fill = parseColor(style.fill);
      if (!fill) return null;
      fill[3] *= Number(style.fillOpacity) * opacity;
      return fill[3] > 0.02 ? fill : null;
    }
    if (style.backgroundImage !== 'none') return 'image';
    const background = parseColor(style.backgroundColor);
    if (!background) return null;
    background[3] *= opacity;
    return background[3] > 0.02 ? background : null;
  }

  // Whether a layer above something actually hides it: mostly opaque paint,
  // not a faint glow or tint (blurred blobs at 10% opacity are decoration).
  function obscures(el) {
    const paint = paintOf(el);
    if (paint === null) return false;
    const style = getComputedStyle(el);
    if (Number(style.opacity) < 0.5) return false;
    if (Array.isArray(paint)) return paint[3] >= 0.5;
    if (MEDIA.has(el.tagName.toLowerCase())) return true;
    const stops = [...style.backgroundImage.matchAll(/rgba?\([^)]+\)/g)].map((m) => parseColor(m[0]));
    return stops.length === 0 || stops.some((c) => c && c[3] >= 0.5);
  }

  // What shows through a page that paints nothing (inspect's backdrop option).
  let backdrop = [255, 255, 255, 1];

  // The colour behind a point, composited from the layers under the text.
  function backgroundAt(layers) {
    let colour = null;
    for (const el of layers) {
      const paint = paintOf(el);
      if (!paint) continue;
      if (paint === 'image') return { unknown: true, el };
      colour = colour ? over(colour, paint) : paint;
      if (colour[3] >= 0.99) return { colour, el };
    }
    return { colour: colour ? over(colour, backdrop) : backdrop, el: null };
  }

  // ---- collecting text ----

  function collectTexts(frame) {
    const byElement = new Map();
    const walker = document.createTreeWalker(frame.el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const el = node.parentElement;
      if (!el || SKIP.has(el.tagName.toLowerCase())) continue;
      if (el.closest('[data-cairnly-chrome], #cairnly-artifact-error')) continue;
      if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
      if (!rects.length) continue;
      let entry = byElement.get(el);
      if (!entry) {
        entry = { el, text: '', rects: [], style: getComputedStyle(el) };
        byElement.set(el, entry);
      }
      entry.text = entry.text ? entry.text + ' ' + text : text;
      entry.rects.push(...rects);
    }
    return [...byElement.values()];
  }

  function frameOf(canvas) {
    const box = canvas.getBoundingClientRect();
    const scale = Number(canvas.getAttribute('data-cairnly-scale')) || 1;
    const slide = canvas.hasAttribute('data-cairnly-slide') ? Number(canvas.getAttribute('data-cairnly-slide')) : undefined;
    return {
      el: canvas,
      fixed: true,
      slide,
      scale,
      width: canvas.offsetWidth,
      height: canvas.offsetHeight,
      local: (r) => ({ x: (r.left - box.left) / scale, y: (r.top - box.top) / scale, w: r.width / scale, h: r.height / scale }),
    };
  }

  function pageFrame() {
    return {
      el: document.body || document.documentElement,
      fixed: false,
      slide: undefined,
      scale: 1,
      width: window.innerWidth,
      height: size().height,
      local: (r) => ({ x: r.left + window.scrollX, y: r.top + window.scrollY, w: r.width, h: r.height }),
    };
  }

  // ---- checks ----

  function report(issues, frame, entry, type, detail) {
    issues.push({ type, slide: frame.slide, line: sourceLine(entry.el), element: tagOf(entry.el), text: snippet(entry.text, 48), detail });
  }

  function checkBounds(frame, entry, issues) {
    if (!frame.fixed) return false;
    const box = union(entry.rects.map(frame.local));
    const edges = [];
    if (box.x < -2) edges.push(round(-box.x) + 'px past the left edge');
    if (box.y < -2) edges.push(round(-box.y) + 'px past the top edge');
    if (box.x + box.w > frame.width + 2) edges.push(round(box.x + box.w - frame.width) + 'px past the right edge');
    if (box.y + box.h > frame.height + 2) edges.push(round(box.y + box.h - frame.height) + 'px past the bottom edge');
    if (edges.length) {
      report(issues, frame, entry, 'outside-canvas', 'runs ' + edges.join(' and ') + ' of the ' + (frame.slide ? 'slide' : 'canvas'));
    }
    return edges.length > 0;
  }

  function checkClip(frame, entry, issues) {
    const style = entry.style;
    if (style.textOverflow === 'ellipsis' && entry.el.scrollWidth > entry.el.clientWidth + 1) {
      report(issues, frame, entry, 'truncated-text', 'is cut short with an ellipsis');
      return;
    }
    if (style.webkitLineClamp && style.webkitLineClamp !== 'none' && entry.el.scrollHeight > entry.el.clientHeight + 1) {
      report(issues, frame, entry, 'truncated-text', 'is cut short by a line clamp');
      return;
    }
    const tolerance = 1.5 * frame.scale;
    for (let box = entry.el; box && box !== frame.el && frame.el.contains(box); box = box.parentElement) {
      const boxStyle = getComputedStyle(box);
      const hides = (v) => v === 'hidden' || v === 'clip';
      const scrolls = (v) => v === 'auto' || v === 'scroll';
      const clipX = hides(boxStyle.overflowX) || (frame.fixed && scrolls(boxStyle.overflowX));
      const clipY = hides(boxStyle.overflowY) || (frame.fixed && scrolls(boxStyle.overflowY));
      if (!clipX && !clipY) continue;
      const limit = box.getBoundingClientRect();
      const cut = entry.rects.some((r) =>
        (clipX && (r.left < limit.left - tolerance || r.right > limit.right + tolerance)) ||
        (clipY && (r.top < limit.top - tolerance || r.bottom > limit.bottom + tolerance)));
      if (cut) {
        const how = hides(boxStyle.overflowX) || hides(boxStyle.overflowY) ? 'is cut off by ' : 'only fits by scrolling inside ';
        report(issues, frame, entry, 'clipped-text', how + (box === entry.el ? 'its own box' : named(box)));
        return;
      }
    }
  }

  function fontSizeOf(entry) {
    return parseFloat(entry.style.fontSize) || 16;
  }

  function checkSize(frame, entry, minFontPx, issues) {
    const px = fontSizeOf(entry);
    if (px < minFontPx - 0.5) {
      report(issues, frame, entry, 'small-text', 'is ' + round(px) + 'px, too small to read here (under ' + minFontPx + 'px)');
    }
  }

  // Up to six points along the middle of the text's first lines.
  function samplePoints(rects) {
    const points = [];
    for (const r of rects.slice(0, 2)) {
      const y = r.top + r.height / 2;
      for (const f of [0.15, 0.5, 0.85]) points.push([r.left + r.width * f, y]);
    }
    return points.filter(([x, y]) => x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight);
  }

  function checkLayers(frame, entry, issues) {
    const el = entry.el;
    const svgText = el instanceof SVGElement;
    const ink = parseColor(svgText ? entry.style.fill : entry.style.color);
    const px = fontSizeOf(entry);
    const bold = Number(entry.style.fontWeight) >= 700;
    const needed = px >= 24 || (bold && px >= 18.5) ? 3 : 4.5;
    let covered = null;
    let worst = null;
    const backs = [];
    for (const [x, y] of samplePoints(entry.rects)) {
      const stack = document.elementsFromPoint(x, y);
      const at = stack.findIndex((e) => e === el || el.contains(e));
      if (at < 0) continue;
      if (!covered) {
        covered = stack.slice(0, at).find((e) => !e.contains(el) && !e.closest('[data-cairnly-chrome]') && obscures(e)) || null;
      }
      const back = backgroundAt(stack.slice(at));
      backs.push(back);
      if (back.unknown || !ink || ink[3] < 0.05) continue;
      const ratio = contrast(over(ink, back.colour), back.colour);
      if (!worst || ratio < worst.ratio) worst = { ratio, back };
    }
    if (covered) {
      report(issues, frame, entry, 'covered-text', 'is hidden under ' + named(covered));
      return;
    }
    if (worst && worst.ratio < needed) {
      const against = worst.back.el ? named(worst.back.el) + ' (' + hex(worst.back.colour) + ')' : 'the page (' + hex(worst.back.colour) + ')';
      report(issues, frame, entry, 'low-contrast',
        'has contrast ' + worst.ratio.toFixed(1) + ':1 against ' + against + '; it needs ' + needed + ':1');
      return;
    }
    const known = backs.filter((b) => !b.unknown);
    for (const b of known) {
      if (b.el !== known[0].el && contrast(b.colour, known[0].colour) > 1.4) {
        const named1 = known[0].el ? named(known[0].el) : 'the page';
        const named2 = b.el ? named(b.el) : 'the page';
        report(issues, frame, entry, 'mixed-background', 'sits partly on ' + named1 + ' and partly on ' + named2);
        return;
      }
    }
  }

  function checkOverlaps(frame, entries, issues) {
    const list = entries.slice(0, 300);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        let overlap = false;
        for (const ra of a.rects) {
          for (const rb of b.rects) {
            const area = intersection(ra, rb);
            if (area > 0.2 * Math.min(ra.width * ra.height, rb.width * rb.height)) overlap = true;
          }
        }
        if (overlap) {
          const line = sourceLine(b.el);
          report(issues, frame, a, 'overlapping-text',
            'overlaps the text "' + snippet(b.text, 32) + '" <' + tagOf(b.el) + '>' + (line ? ' (line ' + line + ')' : ''));
        }
      }
    }
  }

  // A line of display text that breaks with one or two words alone on a short
  // last line ("… by / 20 Oct."). Only display sizes on fixed canvases, where
  // every break is seen, and not where the page already balances its lines.
  function checkOrphan(frame, entry, issues) {
    if (!frame.fixed || fontSizeOf(entry) < 36 || entry.text.length > 400) return;
    const wrap = (entry.style.textWrapStyle || entry.style.textWrap || '') + '';
    if (/balance|pretty/.test(wrap)) return;
    const node = [...entry.el.childNodes].filter((n) => n.nodeType === 3 && n.nodeValue.trim()).pop();
    if (!node) return;
    const lines = [...new Set(entry.rects.map((r) => Math.round(r.top)))];
    if (lines.length < 2) return;
    const lastTop = Math.max(...lines);
    const widest = Math.max(...entry.rects.map((r) => r.width));
    const lastWidth = entry.rects.filter((r) => Math.abs(Math.round(r.top) - lastTop) <= 2).reduce((sum, r) => sum + r.width, 0);
    if (lastWidth > 0.4 * widest) return;
    const words = [];
    const pattern = /\S+/g;
    for (let m = pattern.exec(node.nodeValue); m; m = pattern.exec(node.nodeValue)) {
      const range = document.createRange();
      range.setStart(node, m.index);
      range.setEnd(node, m.index + m[0].length);
      const r = range.getBoundingClientRect();
      if (r.width > 0) words.push({ word: m[0], top: Math.round(r.top) });
    }
    const last = words.filter((w) => Math.abs(w.top - lastTop) <= 2);
    if (words.length >= 4 && last.length > 0 && last.length <= 2) {
      report(issues, frame, entry, 'orphan',
        'breaks with "' + last.map((w) => w.word).join(' ') + '" alone on its last line: add text-wrap: balance (Tailwind text-balance) or keep those words together');
    }
  }

  // A panel holding text (a card, a call-to-action box) that overlaps another
  // shape: hidden partly under it, or running onto it (where a shape of the
  // same colour swallows the panel's edge). The text may be clear while the
  // panel is visibly cut.
  function checkBoxes(frame, entries, issues) {
    const frameArea = frame.width * frame.height;
    const small = (el) => {
      const r = el.getBoundingClientRect();
      return (r.width / frame.scale) * (r.height / frame.scale) < 0.6 * frameArea;
    };
    const unrelated = (el, box) => !el.contains(box) && !box.contains(el) && !el.closest('[data-cairnly-chrome]');
    const seen = new Set();
    for (const entry of entries) {
      let box = entry.el;
      while (box && box !== frame.el && paintOf(box) === null) box = box.parentElement;
      if (!box || box === frame.el || seen.has(box) || !small(box)) continue;
      seen.add(box);
      const r = box.getBoundingClientRect();
      const inset = Math.min(12 * frame.scale, r.width / 4, r.height / 4);
      const points = [
        [r.left + inset, r.top + r.height / 2], [r.right - inset, r.top + r.height / 2],
        [r.left + r.width / 2, r.top + inset], [r.left + r.width / 2, r.bottom - inset],
        [r.left + inset, r.top + inset], [r.right - inset, r.top + inset],
        [r.left + inset, r.bottom - inset], [r.right - inset, r.bottom - inset],
      ].filter(([x, y]) => x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight);
      let detail = null;
      for (const [x, y] of points) {
        const stack = document.elementsFromPoint(x, y);
        const at = stack.findIndex((e) => e === box || box.contains(e));
        if (at < 0) continue;
        const above = stack.slice(0, at).find((e) => unrelated(e, box) && obscures(e));
        if (above) {
          detail = 'is a panel partly hidden under ' + named(above);
          break;
        }
        const below = stack.slice(at + 1).find((e) => unrelated(e, box) && small(e) && obscures(e));
        if (below) {
          const mine = paintOf(box);
          const theirs = paintOf(below);
          const alike = Array.isArray(mine) && Array.isArray(theirs) && contrast(mine, theirs) < 1.3;
          detail = 'is a panel that runs onto ' + named(below) + (alike ? ', the same colour, so its edge disappears' : '');
          break;
        }
      }
      if (detail) {
        issues.push({ type: 'covered-box', slide: frame.slide, line: sourceLine(box), element: tagOf(box), text: snippet(entry.text, 48), detail });
      }
    }
  }

  // Content packed into the top of a fixed canvas, with a large empty band
  // below it: the evidence needs the room, or the layout rebalancing. Centred
  // and bottom-anchored layouts (title slides) leave space on purpose and pass.
  function checkSpace(frame, entries, issues) {
    if (!frame.fixed || !entries.length) return;
    const frameArea = frame.width * frame.height;
    const boxes = entries.flatMap((entry) => entry.rects.map(frame.local));
    for (const el of frame.el.querySelectorAll('svg, img, canvas, video, [style], [class]')) {
      if (el.closest('[data-cairnly-chrome]')) continue;
      const r = el.getBoundingClientRect();
      const box = frame.local(r);
      if (box.w < 2 || box.h < 2 || box.w * box.h > 0.6 * frameArea) continue;
      const tag = el.tagName.toLowerCase();
      if (MEDIA.has(tag) || tag === 'svg' || paintOf(el) !== null) boxes.push(box);
    }
    const content = union(boxes);
    const top = Math.max(0, content.y);
    const bottom = Math.max(0, frame.height - (content.y + content.h));
    if (bottom > 0.25 * frame.height && top < bottom / 2) {
      const share = round((bottom / frame.height) * 100);
      issues.push({
        type: 'empty-space', slide: frame.slide, element: frame.slide ? 'slide' : 'canvas',
        detail: 'leaves its bottom ' + share + '% empty: give the chart, image or diagram the room, or rebalance the layout; do not enlarge text to fill it',
      });
    }
  }

  function checkPageWidth(issues) {
    const limit = window.innerWidth + 1;
    if (document.documentElement.scrollWidth <= limit) return;
    const wide = [...document.body.querySelectorAll('*')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.right <= limit || r.width === 0) return false;
      const parent = el.parentElement;
      return !parent || parent === document.body || parent.getBoundingClientRect().right <= limit;
    }).slice(0, 3);
    for (const el of wide) {
      const r = el.getBoundingClientRect();
      issues.push({
        type: 'page-overflow',
        line: sourceLine(el),
        element: tagOf(el),
        text: snippet((el.textContent || '').replace(/\s+/g, ' ').trim(), 48) || undefined,
        detail: 'reaches ' + round(r.right) + 'px, past the ' + window.innerWidth + 'px window, so the page scrolls sideways',
      });
    }
  }

  function isBlank(frame, entries) {
    if (entries.length) return false;
    for (const el of frame.el.querySelectorAll('*')) {
      if (el.closest('[data-cairnly-chrome]')) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 1 && r.height > 1 && paintOf(el) !== null) return false;
      if (r.width > 1 && r.height > 1 && el.tagName.toLowerCase() === 'svg') return false;
    }
    return true;
  }

  function outlineOf(frame, entries, max) {
    const ranked = entries.length > max
      ? [...entries].sort((a, b) => fontSizeOf(b) - fontSizeOf(a)).slice(0, max)
      : entries;
    return ranked
      .map((entry) => {
        const box = union(entry.rects.map(frame.local));
        const ink = parseColor(entry.el instanceof SVGElement ? entry.style.fill : entry.style.color);
        return {
          slide: frame.slide,
          line: sourceLine(entry.el),
          text: snippet(entry.text, 60),
          x: round(box.x), y: round(box.y), width: round(box.w), height: round(box.h),
          fontSize: round(fontSizeOf(entry)),
          fontWeight: Number(entry.style.fontWeight) || 400,
          color: ink ? hex(ink) : entry.style.color,
        };
      })
      .sort((a, b) => a.y - b.y || a.x - b.x);
  }

  // One issue per problem, not per element: the same finding on the same kind
  // of element from the same line (every tick of one chart axis) is one entry
  // listing its texts.
  function grouped(issues) {
    const groups = new Map();
    for (const issue of issues) {
      const key = [issue.type, issue.slide, issue.line, issue.element, issue.detail].join('|');
      const group = groups.get(key);
      if (!group) {
        groups.set(key, { ...issue, texts: issue.text ? [issue.text] : [] });
      } else if (issue.text && !group.texts.includes(issue.text)) {
        group.texts.push(issue.text);
      }
    }
    return [...groups.values()].map(({ texts, ...issue }) => (
      texts.length > 1
        ? { ...issue, text: texts.slice(0, 4).map((t) => snippet(t, 16)).join(', ') + (texts.length > 4 ? ', …' : ''), count: texts.length }
        : issue
    ));
  }

  function inspect(options) {
    backdrop = (options.backdrop && parseColor(options.backdrop)) || [255, 255, 255, 1];
    // Decorative layers often set pointer-events: none, which hides them from
    // hit testing; let every element take part while the probe looks.
    const hitAll = document.createElement('style');
    hitAll.textContent = '*, *::before, *::after { pointer-events: auto !important; }';
    document.head.appendChild(hitAll);
    try {
      const canvases = [...document.querySelectorAll('[data-cairnly-canvas]')];
      const frames = canvases.length ? canvases.map(frameOf) : [pageFrame()];
      const issues = [];
      const outline = [];
      for (const frame of frames) {
        const entries = collectTexts(frame);
        if (isBlank(frame, entries)) {
          issues.push({ type: 'blank', slide: frame.slide, element: frame.slide ? 'slide' : 'page', detail: 'draws nothing visible' });
          continue;
        }
        for (const entry of entries) {
          // Text past the canvas edge is also cut by whatever fills the
          // canvas; one finding is enough.
          if (!checkBounds(frame, entry, issues)) checkClip(frame, entry, issues);
          checkSize(frame, entry, options.minFontPx, issues);
          checkLayers(frame, entry, issues);
          checkOrphan(frame, entry, issues);
        }
        checkOverlaps(frame, entries, issues);
        checkBoxes(frame, entries, issues);
        checkSpace(frame, entries, issues);
        if (options.outline) outline.push(...outlineOf(frame, entries, frames.length > 1 ? 6 : 40));
      }
      if (!canvases.length) checkPageWidth(issues);
      return {
        canvases: frames.map((f) => ({ slide: f.slide, width: f.width, height: f.height })),
        issues: grouped(issues).slice(0, 60),
        outline,
      };
    } finally {
      hitAll.remove();
    }
  }

  window.__cairnlyProbe = { state, size, inspect };
})();`;
