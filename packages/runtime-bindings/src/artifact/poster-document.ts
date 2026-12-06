/**
 * Posters: one JSX/TSX module whose default export is a component, laid out on
 * a fixed-size canvas and scaled to fit. `export const size` picks the canvas:
 * a preset name from `POSTER_SIZES` or `{ width, height }` in pixels. A capture
 * page (the agent's render check) draws the canvas at its real size instead.
 */

import { CAPTURE_CANVAS_SCRIPT, CAPTURE_STYLE } from './capture.js';
import { FIXED_STAGE_SCRIPT, FIXED_STAGE_STYLE } from './fixed-stage.js';
import { modulePage, scriptJson, type ArtifactPageOptions } from './module-page.js';

/** Canvas presets, in CSS pixels (A-series at 150 dpi). */
export const POSTER_SIZES: Readonly<Record<string, { width: number; height: number }>> = {
	a4: { width: 1240, height: 1754 },
	'a4-landscape': { width: 1754, height: 1240 },
	a3: { width: 1754, height: 2480 },
	portrait: { width: 1080, height: 1350 },
	square: { width: 1080, height: 1080 },
	story: { width: 1080, height: 1920 },
	landscape: { width: 1920, height: 1080 },
};

export const DEFAULT_POSTER_SIZE = 'portrait';

// Shown to people: the canvas on a backdrop (the host's, when it gives one), scaled to fit the frame.
const VIEWER_STYLE = `${FIXED_STAGE_STYLE}
  body { background: var(--cairnly-backdrop, #d4d4d8); }
  .cairnly-poster { display: flex; flex-direction: column; height: 100%; }`;
const VIEWER_RENDER = `h('div', { className: 'cairnly-poster' },
    h(Stage, { width: size.width, height: size.height, padding: 32 }, h(Boundary, null, h(Poster))))`;

// Captured for the agent: the canvas alone, at its real size.
const CAPTURE_SCRIPT = `  const h = React.createElement;
${CAPTURE_CANVAS_SCRIPT}`;
const CAPTURE_RENDER = 'h(Canvas, { width: size.width, height: size.height }, h(Boundary, null, h(Poster)))';

/** A complete HTML document that compiles the poster in `source` and shows it on its canvas. */
export function posterArtifactDocument(source: string, title = 'Poster', options: ArtifactPageOptions = {}): string {
	const capture = options.capture !== undefined;
	return modulePage({
		...options,
		source,
		title,
		style: capture ? CAPTURE_STYLE : VIEWER_STYLE,
		mount: `${capture ? CAPTURE_SCRIPT : FIXED_STAGE_SCRIPT}
  const SIZES = ${scriptJson(POSTER_SIZES)};
  const Poster = module.default;
  if (typeof Poster !== 'function' && !(Poster && typeof Poster === 'object')) {
    throw new Error('A poster artifact must export a component as its default export.');
  }
  const requested = module.size ?? ${scriptJson(DEFAULT_POSTER_SIZE)};
  const size = typeof requested === 'string' ? SIZES[requested] : requested;
  if (!size || !(size.width > 0) || !(size.height > 0)) {
    throw new Error('Poster size must be one of ' + Object.keys(SIZES).join(', ') + ', or { width, height } in pixels.');
  }
  createRoot(root).render(${capture ? CAPTURE_RENDER : VIEWER_RENDER});
`,
	});
}
