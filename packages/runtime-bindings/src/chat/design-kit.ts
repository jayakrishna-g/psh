/**
 * The design kit for visuals the agent draws inside a reply: pages shown with
 * `show_html` and ```svg blocks in Markdown.
 *
 * Both read the app's theme as CSS custom properties holding full colours
 * (`INLINE_HTML_THEME_TOKENS`: `--foreground`, `--chart-1`, …), set on the
 * page's :root or on the SVG block's wrapper. On top of those the kit gives:
 *   - colour classes for SVG (`.c-blue` … `.c-gray`): a shape gets a tinted
 *     fill and a solid stroke of that colour, text a readable shade of it, in
 *     light and dark alike; plus text and line helpers (`.t`, `.ts`, `.th`,
 *     `.line`, `.box`);
 *   - form styles for pages: inputs, selects, sliders, buttons and checkboxes
 *     in the app's look;
 *   - an import map, so a page's module scripts can import `three`, `d3` and
 *     `chart.js` by name from esm.sh, one of the CDNs the sandbox allows.
 *
 * The runtime tells the model about these (`DESIGN_KIT_COLOR_CLASSES` and the
 * libraries are kept equal to its instructions by a test there).
 *
 * Pure (no DOM) so every client and node:test can import it.
 */

/** Colour classes for SVG, each tied to a theme colour. */
export const DESIGN_KIT_COLORS = {
	blue: 'var(--chart-1)',
	teal: 'var(--chart-2)',
	amber: 'var(--chart-3)',
	purple: 'var(--chart-4)',
	pink: 'var(--chart-5)',
	green: 'var(--success)',
	red: 'var(--destructive)',
	gray: 'var(--muted-foreground)',
} as const;

export const DESIGN_KIT_COLOR_CLASSES = Object.keys(DESIGN_KIT_COLORS).map((name) => `c-${name}`);

/** Library name → pinned esm.sh URL. */
export const DESIGN_KIT_IMPORTS: Readonly<Record<string, string>> = {
	three: 'https://esm.sh/three@0.169.0',
	'three/addons/': 'https://esm.sh/three@0.169.0/examples/jsm/',
	d3: 'https://esm.sh/d3@7.9.0',
	'chart.js': 'https://esm.sh/chart.js@4.4.4',
	'chart.js/auto': 'https://esm.sh/chart.js@4.4.4/auto',
};

const SHAPES = 'rect,circle,ellipse,polygon,path';

/**
 * The SVG classes, scoped under `scope` (`:root` in a page, the block's
 * wrapper in Markdown). Only elements that carry no colour of their own get a
 * colour from a class, since CSS outranks SVG presentation attributes.
 */
export function designKitSvgCss(scope: string): string {
	const colors = Object.entries(DESIGN_KIT_COLORS)
		.map(([name, value]) => `${scope} .c-${name}{--c:${value}}`)
		.join('');
	const tinted = DESIGN_KIT_COLOR_CLASSES.map((name) => `.${name}`).join(',');
	return (
		colors +
		// A class on a group colours its shapes and text; on a shape or text,
		// itself. An element's own fill or stroke attribute stays: a connector
		// drawn inside a coloured group with fill="none" is a line, not a tinted
		// wedge. Those attribute checks sit in :where() so they add no
		// specificity: the helpers below (doubled up, 0,3,0 with the scope)
		// still beat a colour class (0,2,1), and a colour class beats the
		// default text colour (0,1,2).
		`${scope} :is(${tinted}):is(${SHAPES}):where(:not([fill])),${scope} :is(${tinted}) :is(${SHAPES}):where(:not([fill])){fill:color-mix(in srgb,var(--c) 16%,var(--background))}` +
		`${scope} :is(${tinted}):is(${SHAPES}):where(:not([stroke])),${scope} :is(${tinted}) :is(${SHAPES}):where(:not([stroke])){stroke:var(--c)}` +
		`${scope} :is(${tinted}):is(text):where(:not([fill])),${scope} :is(${tinted}) text:where(:not([fill])){fill:color-mix(in srgb,var(--c) 70%,var(--foreground))}` +
		`${scope} svg text:where(:not([fill])){fill:var(--foreground)}` +
		// Text would otherwise inherit the outline of a box or group around it.
		`${scope} svg text:not([stroke]){stroke:none}` +
		`${scope} svg text:not([font-family]){font-family:var(--font-sans)}` +
		`${scope} .t.t{fill:var(--foreground);stroke:none;font-size:14px}` +
		`${scope} .ts.ts{fill:var(--muted-foreground);stroke:none;font-size:12px}` +
		`${scope} .th.th{fill:var(--foreground);stroke:none;font-size:14px;font-weight:500}` +
		`${scope} .line.line{fill:none;stroke:var(--muted-foreground);stroke-width:1.5}` +
		// A border mixed from the text colour, so a box stays visible on themes
		// whose --border is close to the background.
		`${scope} .box.box{fill:var(--card);stroke:color-mix(in srgb,var(--foreground) 22%,var(--background))}`
	);
}

/** Form controls in the app's look; a page's own CSS overrides any of it. */
export const DESIGN_KIT_FORM_CSS =
	':where(input,select,textarea,button){font:inherit;color:inherit}' +
	':where(input:not([type=range],[type=checkbox],[type=radio],[type=color]),select,textarea){box-sizing:border-box;padding:6px 10px;border:1px solid var(--border);border-radius:var(--radius);background:var(--card);color:var(--foreground)}' +
	':where(button){padding:6px 12px;border:1px solid var(--border);border-radius:var(--radius);background:var(--card);color:var(--foreground);cursor:pointer}' +
	':where(button:hover){background:color-mix(in srgb,var(--foreground) 8%,var(--card))}' +
	':where(button.primary){border-color:transparent;background:var(--primary);color:var(--primary-foreground)}' +
	':where(input[type=range],input[type=checkbox],input[type=radio],progress){accent-color:var(--primary)}' +
	':where(label){color:var(--muted-foreground);font-size:12px}' +
	':where(table){border-collapse:collapse}:where(th,td){padding:6px 10px;border-bottom:1px solid var(--border);text-align:left}' +
	':where(th){color:var(--muted-foreground);font-weight:500}';

export function designKitImportMapTag(): string {
	return `<script type="importmap">${JSON.stringify({ imports: DESIGN_KIT_IMPORTS })}</script>`;
}
