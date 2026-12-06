/**
 * The page every module-based artifact (`react`, `slides`) runs as inside the
 * artifact sandbox, an opaque-origin iframe whose CSP only reaches the
 * allowlisted CDNs:
 *
 * - an import map points `react`, `react-dom/client` and `react/jsx-runtime`
 *   at one pinned React on esm.sh, and every other package the module imports
 *   at esm.sh with React kept external, so all of them share that one React;
 * - Sucrase (also from esm.sh) strips types and compiles JSX in the page;
 * - the compiled module is imported from a blob URL and handed to the kind's
 *   mount code, with Tailwind's CDN build available for styling;
 * - load and render errors show in the frame instead of a blank page;
 * - an annotatable page (Desktop) also compiles JSX in dev mode so each DOM
 *   element carries its source position, and carries the annotate agent
 *   (see `annotate-agent.ts`);
 * - a capture page (the agent's render check, see `capture.ts`) stamps source
 *   positions the same way and lets the kind draw without its viewer chrome.
 *
 * Desktop and the web client both build artifact pages through this module, so
 * the two never disagree about what an artifact can import or how it runs.
 */

import { JSX_SOURCE_SHIM, annotateAgentScript } from './annotate-agent.js';
import { inlineArtifactAssets, type ArtifactAssetUrls } from './assets.js';
import type { ArtifactCapture } from './capture.js';
import { statusReporterScript } from './status.js';

/** Versions for packages artifacts commonly use; anything else resolves to esm.sh's latest. */
export const REACT_ARTIFACT_PACKAGES: Readonly<Record<string, string>> = {
	react: '18.3.1',
	'react-dom': '18.3.1',
	recharts: '2.15.3',
	'lucide-react': '0.469.0',
	d3: '7.9.0',
	lodash: '4.17.21',
	'date-fns': '4.1.0',
	mathjs: '13.2.3',
	papaparse: '5.4.1',
	three: '0.170.0',
	'chart.js': '4.4.7',
	'framer-motion': '11.15.0',
	clsx: '2.1.1',
};

const ESM = 'https://esm.sh';
const SUCRASE = `${ESM}/sucrase@3.35.0`;
const TAILWIND = 'https://cdn.tailwindcss.com';
const REACT_EXTERNAL = 'external=react,react-dom';

const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])([^'"\n]+)\1/g;

/** The bare package specifiers a module imports (`recharts`, `lodash/debounce`, `@scope/pkg`). */
export function bareImports(source: string): string[] {
	const found = new Set<string>();
	for (const match of source.matchAll(IMPORT_SPECIFIER)) {
		const specifier = match[2]!;
		if (/^(?:[./]|[a-z][a-z0-9+.-]*:)/i.test(specifier)) continue;
		found.add(specifier);
	}
	return [...found].sort();
}

function packageName(specifier: string): string {
	const parts = specifier.split('/');
	return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

function esmUrl(specifier: string): string {
	const name = packageName(specifier);
	const version = REACT_ARTIFACT_PACKAGES[name];
	const subpath = specifier.slice(name.length);
	return `${ESM}/${name}${version ? `@${version}` : ''}${subpath}?${REACT_EXTERNAL}`;
}

/** The page's import map: React itself once, every other import from esm.sh sharing it. */
export function reactArtifactImportMap(source: string): Record<string, string> {
	const react = `${ESM}/react@${REACT_ARTIFACT_PACKAGES.react}`;
	const reactDom = `${ESM}/react-dom@${REACT_ARTIFACT_PACKAGES['react-dom']}`;
	const imports: Record<string, string> = {
		react,
		'react/jsx-runtime': `${react}/jsx-runtime`,
		'react-dom': `${reactDom}?external=react`,
		'react-dom/client': `${reactDom}/client?external=react`,
	};
	for (const specifier of bareImports(source)) {
		if (!(specifier in imports)) imports[specifier] = esmUrl(specifier);
	}
	return imports;
}

/** JSON that is safe inside an inline `<script>`: no `</script>`, no `<!--`. */
export function scriptJson(value: unknown): string {
	return JSON.stringify(value).replace(/</g, '\\u003c');
}

export function escapeHtml(text: string): string {
	return text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The colours around a fixed-size canvas, e.g. the host app's own surface and text. */
export type ArtifactBackdrop = { background: string; foreground: string };

/** Options every artifact page builder takes. */
export type ArtifactPageOptions = {
	/** Let the host annotate the page's elements (see `annotate-agent.ts`). */
	annotatable?: boolean;
	/** Build the page for a render check instead of for people (see `capture.ts`). */
	capture?: ArtifactCapture;
	/**
	 * Sit a deck's or poster's canvas on these colours instead of the page's
	 * own backdrop, so it blends into the host. Pages without a canvas ignore it.
	 */
	backdrop?: ArtifactBackdrop;
	/** Tell the host when the artifact has rendered or failed (see `status.ts`). */
	reportStatus?: boolean;
	/** The artifact's assets as URLs, by the path it references them by (see `assets.ts`). */
	assets?: ArtifactAssetUrls;
};

/** A CSS colour as a computed style gives it (`rgb(…)`, `oklch(…)`, `#…`), or null for anything else. */
function cssColor(value: string): string | null {
	const color = value.trim();
	return /^(?:#[0-9a-f]{3,8}|[a-z]+\([0-9a-z.,%/\s-]+\))$/i.test(color) ? color : null;
}

/** Custom properties a canvas page's chrome reads (`--cairnly-backdrop`, `--cairnly-backdrop-fg`, `--cairnly-stage-shadow`). */
export function backdropStyle(backdrop: ArtifactBackdrop | undefined): string {
	const background = backdrop && cssColor(backdrop.background);
	const foreground = backdrop && cssColor(backdrop.foreground);
	if (!background || !foreground) return '';
	// On the host's own surface the canvas needs an edge more than a drop.
	return `:root { --cairnly-backdrop: ${background}; --cairnly-backdrop-fg: ${foreground};
    --cairnly-stage-shadow: 0 0 0 1px color-mix(in srgb, ${foreground} 10%, transparent), 0 8px 28px rgb(0 0 0 / 0.14); }`;
}

type ModulePageOptions = ArtifactPageOptions & {
	/** The artifact's JSX/TSX module. */
	source: string;
	title: string;
	/** Extra CSS for the page chrome. */
	style?: string;
	/**
	 * Module-script body that mounts the artifact. In scope: `module` (the
	 * compiled artifact module), `React`, `createRoot`, `root` (the mount
	 * element), `showError(title, error)` and `Boundary` (an error boundary
	 * that reports through `showError`).
	 */
	mount: string;
};

/** A complete HTML document that compiles `source` in the sandbox and runs `mount`. */
export function modulePage({
	source,
	title,
	style = '',
	mount,
	annotatable = false,
	capture,
	backdrop,
	reportStatus = false,
	assets,
}: ModulePageOptions): string {
	// The artifact's own asset references, pointed at the URLs the host gave.
	source = inlineArtifactAssets(source, assets);
	// Dev-mode JSX imports `react/jsx-dev-runtime`; point it at the shim that
	// stamps source positions, served from a blob like the module itself.
	const stampSources = annotatable || capture !== undefined;
	const linkCode = stampSources
		? `compiled.code.replace(/(["'])react\\/jsx-dev-runtime\\1/g, JSON.stringify(URL.createObjectURL(new Blob([${scriptJson(JSX_SOURCE_SHIM)}], { type: 'text/javascript' }))))`
		: 'compiled.code';
	return `<!doctype html>
<html lang="en"${capture ? ' data-cairnly-capture=""' : ''}>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<script type="importmap">${scriptJson({ imports: reactArtifactImportMap(source) })}</script>
<script src="${TAILWIND}"></script>
<style>
  html, body { margin: 0; min-height: 100%; }
  body { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  #cairnly-artifact-error { position: relative; z-index: 2147483647; margin: 16px; padding: 12px 14px; border: 1px solid #fca5a5;
    border-radius: 8px; background: #fef2f2; color: #991b1b; font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; }
  #cairnly-artifact-error strong { display: block; margin-bottom: 6px; font-family: ui-sans-serif, system-ui, sans-serif; }
${backdropStyle(backdrop)}
${style}
</style>
</head>
<body>
<div id="root"></div>
<script type="module">
const source = ${scriptJson(source)};
const root = document.getElementById('root');
${statusReporterScript(reportStatus)}
let failed = false;

function showError(title, error) {
  failed = true;
  // The message, not the stack: the stack is React's internals and blob URLs.
  reportStatus('error', { title, message: String(error) });
  let box = document.getElementById('cairnly-artifact-error');
  if (!box) {
    box = document.createElement('div');
    box.id = 'cairnly-artifact-error';
    document.body.prepend(box);
  }
  box.textContent = '';
  const heading = box.appendChild(document.createElement('strong'));
  heading.textContent = title;
  box.appendChild(document.createTextNode(String(error)));
}
window.addEventListener('error', (event) => showError('Runtime error', event.error || event.message));
window.addEventListener('unhandledrejection', (event) => showError('Runtime error', event.reason));

try {
  const { transform } = await import('${SUCRASE}');
  const compiled = transform(source, {
    transforms: ['jsx', 'typescript'],
    jsxRuntime: 'automatic',
    production: ${stampSources ? 'false' : 'true'},
    filePath: 'artifact.tsx',
  });
  const code = ${linkCode};
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  const [module, React, { createRoot }] = await Promise.all([import(url), import('react'), import('react-dom/client')]);
  class Boundary extends React.Component {
    constructor(props) { super(props); this.state = { error: null }; }
    static getDerivedStateFromError(error) { return { error }; }
    componentDidCatch(error) { showError(this.props.label || 'This component crashed', error); }
    render() { return this.state.error ? null : this.props.children; }
  }
${mount}
  // Rendered once React has committed and the browser has painted it.
  requestAnimationFrame(() => requestAnimationFrame(() => { if (!failed) reportStatus('rendered'); }));
} catch (error) {
  showError('This artifact could not be loaded', error);
}
</script>
${annotatable ? annotateAgentScript({ requireSource: true }) : ''}
</body>
</html>
`;
}
