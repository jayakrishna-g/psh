/**
 * Markup rules for SVG the agent draws in a reply: ```svg blocks, and the
 * diagrams pele renders from ```mermaid blocks. Both are put straight into the
 * chat's document (no iframe), so they go through DOMPurify with these rules
 * first: nothing that runs script, navigates, fetches or styles the page
 * around it survives.
 *
 * Pure (no DOM, no aliases) so node:test can import it; `diagram-fences.tsx`
 * runs DOMPurify with it.
 */

/** Larger blocks stay as code: a drawing this big belongs in an artifact. */
export const MAX_INLINE_SVG_CHARS = 200_000;

/**
 * DOMPurify settings for a ```svg block. `<style>` is out because inline SVG
 * shares the page's stylesheet scope; `<a>`, `<image>` and `foreignObject`
 * because they navigate, fetch, or embed HTML. `<use>` stays: the attribute
 * hook below keeps only references to the block's own elements.
 */
export const INLINE_SVG_PURIFY = {
  USE_PROFILES: { svg: true, svgFilters: true },
  FORBID_TAGS: ['script', 'style', 'a', 'image', 'foreignObject', 'iframe', 'animate', 'set'],
  FORBID_ATTR: ['src', 'srcset'],
  RETURN_DOM_FRAGMENT: true,
} as const;

/** DOMPurify settings for pele's diagrams, which draw only shapes and text. */
export const DIAGRAM_SVG_PURIFY = {
  USE_PROFILES: { svg: true, svgFilters: true },
  FORBID_TAGS: ['script', 'style', 'a', 'image', 'foreignObject'],
  FORBID_ATTR: ['href', 'xlink:href', 'src', 'srcset'],
  RETURN_DOM_FRAGMENT: true,
} as const;

/**
 * Whether an attribute value that survived the tag rules is still safe: a
 * reference may point only inside the drawing (`#id`, `url(#id)`), never at a
 * file or another host.
 */
export function isSafeSvgAttribute(name: string, value: string): boolean {
  const attribute = name.toLowerCase();
  if (attribute === 'href' || attribute === 'xlink:href') return value.trim().startsWith('#');
  if (attribute.startsWith('on')) return false;
  const references = [...value.matchAll(/url\(([^)]*)(\)?)/gi)];
  return references.every(([, inner, closed]) => closed && inner!.trim().replace(/^['"]|['"]$/g, '').trim().startsWith('#'));
}

/**
 * The markup with every id it defines given `prefix`, and the references to
 * them (`url(#id)`, `href="#id"`) following. Ids in inline SVG are global to
 * the document: two blocks that both define `#arrow` would share one marker.
 */
export function prefixSvgIds(markup: string, prefix: string): string {
  const ids = new Set<string>();
  for (const match of markup.matchAll(/\sid\s*=\s*(["'])([^"']+)\1/g)) ids.add(match[2]!);
  if (ids.size === 0) return markup;
  const renamed = (id: string) => (ids.has(id) ? `${prefix}-${id}` : id);
  return markup
    .replace(/(\sid\s*=\s*)(["'])([^"']+)\2/g, (_, head: string, quote: string, id: string) => `${head}${quote}${renamed(id)}${quote}`)
    .replace(/url\(\s*(['"]?)#([^'")\s]+)\1\s*\)/g, (_, quote: string, id: string) => `url(${quote}#${renamed(id)}${quote})`)
    .replace(/(\s(?:xlink:)?href\s*=\s*)(["'])#([^"']+)\2/g, (_, head: string, quote: string, id: string) => `${head}${quote}#${renamed(id)}${quote}`);
}

/**
 * The widest a ```svg block draws, in CSS pixels: it fills the reply column
 * but never past 1.5x its viewBox width (and never capped below 280px), so a
 * small drawing keeps its text in scale instead of growing poster-sized.
 * Null when the viewBox gives no width (the block then just fills the column).
 */
export function inlineSvgMaxWidth(viewBox: string | null): number | null {
  const width = Number(viewBox?.trim().split(/[\s,]+/)[2]);
  return Number.isFinite(width) && width > 0 ? Math.max(280, Math.round(width * 1.5)) : null;
}

/** The block's single `<svg>` element's markup, or null when it holds something else. */
export function inlineSvgSource(code: string): string | null {
  const trimmed = code.trim();
  if (!trimmed || trimmed.length > MAX_INLINE_SVG_CHARS) return null;
  const start = trimmed.replace(/^<\?xml[^>]*\?>\s*/i, '').replace(/^<!--[\s\S]*?-->\s*/g, '');
  return /^<svg[\s>]/i.test(start) && /<\/svg>\s*$/i.test(start) ? start : null;
}
