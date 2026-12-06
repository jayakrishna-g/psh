/**
 * Element annotation inside the artifact sandbox.
 *
 * An annotatable page carries a small agent script. While the host turns
 * annotate mode on, the agent outlines the element under the pointer and,
 * on click, reports what was picked instead of letting the page handle the
 * click. The host turns the pick into a comment on the artifact's file.
 *
 * Protocol (the host is the window that embeds the sandbox; `*` is the only
 * target an opaque origin can address):
 *   agent -> host  {type: READY}                once the page has loaded it
 *   host  -> agent {type: MODE, enabled}        turn annotate mode on or off
 *   agent -> host  {type: PICK, ...pick}        an element was clicked
 *   agent -> host  {type: EXIT}                 Escape pressed in the frame
 *   host  -> agent {type: CLEAR}                drop the picked outline
 *
 * Module pages (React, slides, posters) are compiled in JSX dev mode, and a
 * shim for `react/jsx-dev-runtime` stamps each DOM element the artifact writes
 * with `data-cairnly-src="<line>"`, the line of its JSX in the artifact file. Only
 * elements inside one of those are pickable there, so page chrome (the deck's
 * controls, marked `data-cairnly-chrome`, the stage backdrop) never is. Plain
 * HTML pages report the element's tag and its index among elements with that
 * tag, which the host maps back to the source.
 *
 * Pure strings and a parser, no DOM, so node:test can cover them.
 */

import { appendToBody } from './html.js';

export const ANNOTATE_MESSAGES = {
	ready: 'cairnly-artifact-annotate:ready',
	mode: 'cairnly-artifact-annotate:mode',
	pick: 'cairnly-artifact-annotate:pick',
	exit: 'cairnly-artifact-annotate:exit',
	clear: 'cairnly-artifact-annotate:clear',
} as const;

/** Where an element sits in the artifact file, from `data-cairnly-src`. */
export type ArtifactElementSource = {
	/** 1-based line of the element's JSX. */
	line: number;
	/** Lower-case tag of the element that carries the line: the pick itself, or its nearest ancestor that does. */
	tag: string;
	/** The picked element carries the line itself, rather than an ancestor. */
	exact: boolean;
};

export type ArtifactElementPick = {
	/** Lower-case tag name (`h1`, `div`, `path`). */
	tag: string;
	/** Its visible text, whitespace collapsed, at most 300 characters. */
	text: string;
	/** `aria-label`, `alt`, `title`, `placeholder`, `id` and `class`, when set. */
	attributes: Record<string, string>;
	/** Index among the page's elements with this tag, and how many there are. */
	index: number;
	count: number;
	source: ArtifactElementSource | null;
	/** The deck slide it is on (1-based), for slides. */
	slide: number | null;
	/** Its box in the frame's viewport. */
	rect: { x: number; y: number; width: number; height: number };
};

const PICK_ATTRIBUTES = ['aria-label', 'alt', 'title', 'placeholder', 'id', 'class'] as const;

/**
 * Module that stands in for `react/jsx-dev-runtime`: React's production
 * `jsx`, plus the line of the element's JSX as a DOM attribute. (Sucrase's
 * dev-mode source carries a line number but no column.)
 */
export const JSX_SOURCE_SHIM = `import { jsx, Fragment } from 'react/jsx-runtime';
export { Fragment };
export function jsxDEV(type, props, key, isStatic, source) {
  if (typeof type === 'string' && source && props && props['data-cairnly-src'] === undefined) {
    props = Object.assign({}, props, { 'data-cairnly-src': String(source.lineNumber) });
  }
  return jsx(type, props, key);
}
`;

/** The agent, as an inline classic script: it must be listening before the host's first MODE message. */
export function annotateAgentScript({ requireSource }: { requireSource: boolean }): string {
	return `<script data-cairnly-annotate>
(function () {
  "use strict";
  var M = ${JSON.stringify(ANNOTATE_MESSAGES)};
  var REQUIRE_SOURCE = ${requireSource ? 'true' : 'false'};
  var ATTRS = ${JSON.stringify(PICK_ATTRIBUTES)};
  var enabled = false, hovered = null, picked = null, boxes = null;

  function post(message) { window.parent.postMessage(message, "*"); }
  function element(tag, css) {
    var node = document.createElement(tag);
    node.setAttribute("data-cairnly-annotate", "");
    node.style.cssText = css;
    document.documentElement.appendChild(node);
    return node;
  }
  function ui() {
    if (boxes) return boxes;
    var outline = "position:fixed;z-index:2147483646;pointer-events:none;box-sizing:border-box;border-radius:3px;display:none;";
    boxes = {
      style: element("style", ""),
      hover: element("div", outline + "border:2px solid #6366f1;background:rgba(99,102,241,.08);"),
      picked: element("div", outline + "border:2px solid #4f46e5;background:rgba(79,70,229,.16);"),
      label: element("div", "position:fixed;z-index:2147483647;pointer-events:none;display:none;padding:1px 6px;border-radius:3px;" +
        "background:#4f46e5;color:#fff;font:11px/1.5 ui-sans-serif,system-ui,sans-serif;white-space:nowrap;")
    };
    boxes.style.textContent = "html.cairnly-annotating, html.cairnly-annotating * { cursor: crosshair !important; }" +
      " html.cairnly-annotating [data-cairnly-chrome], html.cairnly-annotating [data-cairnly-chrome] * { cursor: default !important; }";
    return boxes;
  }
  function ours(node) { return node.closest && node.closest("[data-cairnly-annotate]"); }
  function sourceHolder(node) { return node.closest ? node.closest("[data-cairnly-src]") : null; }
  function pickable(node) {
    if (!node || node.nodeType !== 1 || ours(node)) return null;
    if (node.closest("[data-cairnly-chrome]")) return null;
    if (node === document.documentElement || node === document.body) return null;
    if (REQUIRE_SOURCE && !sourceHolder(node)) return null;
    return node;
  }
  function place(box, node) {
    if (!node || !node.isConnected) { box.style.display = "none"; return; }
    var r = node.getBoundingClientRect();
    box.style.display = "block";
    box.style.left = r.left + "px"; box.style.top = r.top + "px";
    box.style.width = r.width + "px"; box.style.height = r.height + "px";
  }
  function redraw() {
    var b = ui();
    place(b.hover, enabled && hovered !== picked ? hovered : null);
    place(b.picked, picked);
    var labelled = enabled ? hovered || picked : null;
    if (!labelled || !labelled.isConnected) { b.label.style.display = "none"; return; }
    var r = labelled.getBoundingClientRect();
    b.label.textContent = labelled.tagName.toLowerCase();
    b.label.style.display = "block";
    b.label.style.left = Math.max(0, r.left) + "px";
    b.label.style.top = Math.max(0, r.top - 20) + "px";
  }
  function describe(node) {
    var holder = sourceHolder(node), source = null;
    if (holder) {
      source = { line: Number(holder.getAttribute("data-cairnly-src")), tag: holder.tagName.toLowerCase(), exact: holder === node };
    }
    var same = Array.prototype.filter.call(document.getElementsByTagName(node.tagName), function (n) { return !ours(n); });
    var attributes = {};
    ATTRS.forEach(function (name) {
      var value = node.getAttribute(name);
      if (value) attributes[name] = String(value).slice(0, 200);
    });
    var slide = node.closest("[data-cairnly-slide]");
    var r = node.getBoundingClientRect();
    return {
      type: M.pick,
      tag: node.tagName.toLowerCase(),
      text: String(node.innerText || node.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 300),
      attributes: attributes,
      index: same.indexOf(node),
      count: same.length,
      source: source,
      slide: slide ? Number(slide.getAttribute("data-cairnly-slide")) || null : null,
      rect: { x: r.left, y: r.top, width: r.width, height: r.height }
    };
  }
  function active(event) {
    return enabled && !(event.target && event.target.closest && event.target.closest("[data-cairnly-chrome]"));
  }
  function swallow(event) {
    if (!active(event)) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }
  window.addEventListener("mousemove", function (event) {
    if (!enabled) return;
    var node = pickable(event.target);
    if (node !== hovered) { hovered = node; redraw(); }
  }, true);
  document.documentElement.addEventListener("mouseleave", function () { hovered = null; if (boxes) redraw(); });
  window.addEventListener("click", function (event) {
    if (!active(event)) return;
    swallow(event);
    var node = pickable(event.target);
    if (!node) return;
    picked = node; hovered = null; redraw();
    post(describe(node));
  }, true);
  ["mousedown", "mouseup", "pointerdown", "pointerup", "dblclick", "contextmenu", "auxclick", "submit"].forEach(function (name) {
    window.addEventListener(name, swallow, true);
  });
  window.addEventListener("keydown", function (event) {
    if (!enabled || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    post({ type: M.exit });
  }, true);
  window.addEventListener("scroll", function () { if (boxes) redraw(); }, true);
  window.addEventListener("resize", function () { if (boxes) redraw(); });
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data) return;
    if (data.type === M.mode) {
      enabled = data.enabled === true;
      document.documentElement.classList.toggle("cairnly-annotating", enabled);
      if (!enabled) { hovered = null; picked = null; }
      redraw();
    } else if (data.type === M.clear) {
      picked = null;
      if (boxes) redraw();
    }
  });
  post({ type: M.ready });
})();
</script>`;
}

/** An HTML artifact with the agent added at the end of its body. */
export function withAnnotateAgent(html: string): string {
	return appendToBody(html, annotateAgentScript({ requireSource: false }));
}

function isTag(value: unknown): value is string {
	return typeof value === 'string' && /^[a-z][a-z0-9-]{0,40}$/.test(value);
}

function finite(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function positiveInt(value: unknown): number | null {
	return Number.isInteger(value) && (value as number) > 0 ? (value as number) : null;
}

/**
 * A PICK message, validated. The sandbox runs the artifact's own code, so
 * everything in it is untrusted: shapes are checked and strings bounded.
 */
export function parseArtifactElementPick(data: unknown): ArtifactElementPick | null {
	if (!data || typeof data !== 'object') return null;
	const message = data as Record<string, unknown>;
	if (message.type !== ANNOTATE_MESSAGES.pick || !isTag(message.tag)) return null;
	const rect = message.rect as Record<string, unknown> | null | undefined;
	const x = finite(rect?.x);
	const y = finite(rect?.y);
	const width = finite(rect?.width);
	const height = finite(rect?.height);
	if (x === null || y === null || width === null || height === null) return null;

	const attributes: Record<string, string> = {};
	const rawAttributes = message.attributes;
	if (rawAttributes && typeof rawAttributes === 'object') {
		for (const name of PICK_ATTRIBUTES) {
			const value = (rawAttributes as Record<string, unknown>)[name];
			if (typeof value === 'string' && value.trim()) attributes[name] = value.trim().slice(0, 200);
		}
	}
	const rawSource = message.source as Record<string, unknown> | null | undefined;
	const line = positiveInt(rawSource?.line);
	const sourceTag = isTag(rawSource?.tag) ? rawSource.tag : message.tag;
	const index = Number.isInteger(message.index) && (message.index as number) >= 0 ? (message.index as number) : -1;
	const count = Number.isInteger(message.count) && (message.count as number) >= 0 ? (message.count as number) : 0;

	return {
		tag: message.tag,
		text: typeof message.text === 'string' ? message.text.replace(/\s+/g, ' ').trim().slice(0, 300) : '',
		attributes,
		index: index < count ? index : -1,
		count,
		source: line !== null ? { line, tag: sourceTag, exact: rawSource?.exact === true } : null,
		slide: positiveInt(message.slide),
		rect: { x, y, width: Math.max(0, width), height: Math.max(0, height) },
	};
}
