/**
 * Slide decks: one JSX/TSX module whose default export is an array of slide
 * components. Each slide is laid out on a 1920×1080 stage and scaled to fit;
 * the deck adds keyboard and button navigation, a slide counter, optional
 * speaker notes (`export const notes = [...]`, same order) and full-screen
 * presenting. Web technology all the way down: no PowerPoint involved.
 *
 * The current slide sits in a `data-cairnly-slide` wrapper (its number) and the
 * controls are `data-cairnly-chrome`, so element annotations know the slide and
 * never pick the deck's own buttons.
 *
 * A capture page (the agent's render check) draws one slide at full size, or
 * every slide on an overview sheet, with no deck around them.
 */

import { CAPTURE_CANVAS_SCRIPT, CAPTURE_STYLE, type ArtifactCapture } from './capture.js';
import { FIXED_STAGE_SCRIPT, FIXED_STAGE_STYLE } from './fixed-stage.js';
import { modulePage, scriptJson, type ArtifactPageOptions } from './module-page.js';

export const SLIDE_WIDTH = 1920;
export const SLIDE_HEIGHT = 1080;

const SLIDES = `
  const slides = module.default;
  if (!Array.isArray(slides) || slides.length === 0) {
    throw new Error('A slides artifact must export a non-empty array of slide components as its default export.');
  }
  const render = (Slide) => (typeof Slide === 'function' ? h(Slide) : Slide);
`;

function captureMount(capture: ArtifactCapture): string {
	return `  const h = React.createElement;
${SLIDES}
${CAPTURE_CANVAS_SCRIPT}
  const only = ${scriptJson(capture.slide ?? null)};
  if (only !== null && !(Number.isInteger(only) && only >= 1 && only <= slides.length)) {
    throw new Error('There is no slide ' + only + ': the deck has ' + slides.length + ' slides.');
  }
  createRoot(root).render(only !== null
    ? h(Canvas, { width: ${SLIDE_WIDTH}, height: ${SLIDE_HEIGHT}, slide: only },
        h(Boundary, { label: 'Slide ' + only + ' crashed' }, render(slides[only - 1])))
    : h(Sheet, { width: ${SLIDE_WIDTH}, height: ${SLIDE_HEIGHT}, items: slides.map((Slide, index) =>
        h(Boundary, { label: 'Slide ' + (index + 1) + ' crashed' }, render(Slide))) }));
`;
}

// Presented to people: the stage, the controls, the notes, on the host's backdrop when it
// gives one; the controls take its text colour. Full screen is always a black room.
const DECK_STYLE = `${FIXED_STAGE_STYLE}
  body { background: var(--cairnly-backdrop, #0b0d12); color: var(--cairnly-backdrop-fg, #e5e7eb); }
  .cairnly-deck { display: flex; flex-direction: column; height: 100%; }
  .cairnly-bar { display: flex; align-items: center; gap: 6px; padding: 8px 12px; font: 12px ui-sans-serif, system-ui, sans-serif; }
  .cairnly-bar button { all: unset; cursor: pointer; padding: 4px 9px; border-radius: 6px; color: inherit; }
  .cairnly-bar button:hover { background: color-mix(in srgb, currentColor 10%, transparent); }
  .cairnly-bar button:disabled { opacity: 0.35; cursor: default; background: none; }
  .cairnly-bar .cairnly-count { min-width: 64px; text-align: center; color: color-mix(in srgb, currentColor 60%, transparent); font-variant-numeric: tabular-nums; }
  .cairnly-bar .cairnly-spacer { flex: 1; }
  .cairnly-notes { margin: 0 12px 4px; padding: 8px 12px; max-height: 22%; overflow: auto; border-radius: 8px;
    background: color-mix(in srgb, currentColor 6%, transparent); font: 13px/1.5 ui-sans-serif, system-ui, sans-serif; white-space: pre-wrap; }
  html:fullscreen, html:fullscreen body { background: #000; }
  html:fullscreen .cairnly-bar, html:fullscreen .cairnly-notes { display: none; }
  html:fullscreen .cairnly-stage { padding: 0; }`;
const DECK_MOUNT = `${FIXED_STAGE_SCRIPT}
${SLIDES}
  const notes = Array.isArray(module.notes) ? module.notes : [];
  const toggleFullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});

  function Deck() {
    const [index, setIndex] = React.useState(0);
    const [showNotes, setShowNotes] = React.useState(false);
    const last = slides.length - 1;
    const go = React.useCallback((to) => setIndex(Math.max(0, Math.min(last, to))), [last]);
    React.useEffect(() => {
      const onKey = (event) => {
        if (event.target && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
        const key = event.key;
        if (key === 'ArrowRight' || key === 'PageDown' || key === ' ') { event.preventDefault(); setIndex((i) => Math.min(last, i + 1)); }
        else if (key === 'ArrowLeft' || key === 'PageUp') { event.preventDefault(); setIndex((i) => Math.max(0, i - 1)); }
        else if (key === 'Home') setIndex(0);
        else if (key === 'End') setIndex(last);
        else if (key === 'f' || key === 'F') toggleFullscreen();
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [last]);
    const Slide = slides[index];
    const note = notes[index];
    return h('div', { className: 'cairnly-deck' },
      h(Stage, { width: ${SLIDE_WIDTH}, height: ${SLIDE_HEIGHT} },
        h('div', { 'data-cairnly-slide': index + 1, style: { display: 'contents' } },
          h(Boundary, { key: index, label: 'Slide ' + (index + 1) + ' crashed' }, typeof Slide === 'function' ? h(Slide) : Slide))),
      showNotes && note ? h('div', { className: 'cairnly-notes', 'data-cairnly-chrome': '' }, String(note)) : null,
      h('div', { className: 'cairnly-bar', 'data-cairnly-chrome': '' },
        h('button', { onClick: () => go(index - 1), disabled: index === 0, title: 'Previous (←)' }, '‹ Prev'),
        h('span', { className: 'cairnly-count' }, (index + 1) + ' / ' + slides.length),
        h('button', { onClick: () => go(index + 1), disabled: index === last, title: 'Next (→)' }, 'Next ›'),
        h('span', { className: 'cairnly-spacer' }),
        notes.length ? h('button', { onClick: () => setShowNotes((v) => !v) }, showNotes ? 'Hide notes' : 'Notes') : null,
        h('button', { onClick: toggleFullscreen, title: 'Present (F)' }, 'Present')));
  }
  createRoot(root).render(h(Deck));
`;

/** A complete HTML document that compiles the deck in `source` and presents it. */
export function slidesArtifactDocument(source: string, title = 'Slides', options: ArtifactPageOptions = {}): string {
	return modulePage({
		...options,
		source,
		title,
		style: options.capture ? CAPTURE_STYLE : DECK_STYLE,
		mount: options.capture ? captureMount(options.capture) : DECK_MOUNT,
	});
}
