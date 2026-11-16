/**
 * PNG export for the drawings in a reply (pele diagrams and ```svg blocks).
 *
 * The export is drawn from the live SVG node, so it matches what is on screen
 * in the current theme. On screen the drawing takes its colours and fonts from
 * the page (CSS variables, the design kit's classes); a standalone image has
 * no page, so each element's computed paint and type are written onto the
 * copy first.
 */

/** Scale factor over CSS pixels, so the export stays sharp when zoomed. */
const EXPORT_SCALE = 2;

const PAINTED = [
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'opacity',
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'dominant-baseline',
] as const;

function inlineComputedStyles(source: SVGSVGElement, copy: SVGSVGElement): void {
  const sources = [source, ...source.querySelectorAll('*')];
  const copies = [copy, ...copy.querySelectorAll('*')];
  sources.forEach((element, index) => {
    const target = copies[index] as SVGElement | undefined;
    if (!target) return;
    const computed = getComputedStyle(element);
    for (const property of PAINTED) {
      const value = computed.getPropertyValue(property);
      if (value) target.style.setProperty(property, value);
    }
  });
}

function svgPixelSize(svg: SVGSVGElement): { width: number; height: number } {
  const viewBox = svg.viewBox?.baseVal;
  if (viewBox && viewBox.width > 0 && viewBox.height > 0) {
    return { width: viewBox.width, height: viewBox.height };
  }
  // No usable viewBox: fall back to what the element actually occupies.
  const rect = svg.getBoundingClientRect();
  return { width: Math.max(rect.width, 1), height: Math.max(rect.height, 1) };
}

/**
 * Serialize a rendered drawing to a PNG blob.
 *
 * The copy gets explicit pixel dimensions because an SVG sized in percentages
 * has no intrinsic size once it is loaded as an image, which is what leaves the
 * canvas blank. A background is painted first so the export is readable
 * wherever it is opened, rather than transparent text on a viewer's dark page.
 */
export async function exportSvgToPng(svg: SVGSVGElement, background: string): Promise<Blob> {
  const { width, height } = svgPixelSize(svg);
  const copy = svg.cloneNode(true) as SVGSVGElement;
  inlineComputedStyles(svg, copy);
  copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  copy.setAttribute('width', String(width));
  copy.setAttribute('height', String(height));
  copy.style.maxWidth = 'none';
  copy.style.width = `${width}px`;
  copy.style.height = `${height}px`;

  const markup = new XMLSerializer().serializeToString(copy);
  // A Blob URL rather than base64: it carries UTF-8 labels intact, which the
  // btoa path cannot.
  const source = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('The drawing could not be rasterized.'));
      element.src = source;
    });

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * EXPORT_SCALE);
    canvas.height = Math.round(height * EXPORT_SCALE);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('The drawing could not be rasterized.');
    context.fillStyle = background;
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('The drawing could not be rasterized.'))),
        'image/png',
      );
    });
  } finally {
    URL.revokeObjectURL(source);
  }
}
