/**
 * Inline HTML — a small page the agent shows inside its reply.
 *
 * The runtime's `show_html` tool (local_runtime/harness/capabilities/inline_html)
 * checks the page and answers with a fixed sentence; the page itself is the
 * call's `html` argument, kept in the chat's history like any tool call. So a
 * live stream and a reloaded chat read it the same way: `parseInlineHtmlCall`
 * on a completed call. `buildTimeline` lifts such a call out of its activity
 * group into an `inline-html` item, which Desktop draws as a sandboxed frame
 * and other clients name with a tool label.
 *
 * The frame runs the page in the artifact sandbox (`artifact-sandbox.html`):
 * an opaque origin whose CSP allows only the artifact CDNs. Before it goes in,
 * `injectInlineHtmlBootstrap` puts a theme sheet and a small script at the top
 * of `<head>`. The script speaks this protocol with the host (the window that
 * embeds the frame):
 *   - host → page `{type: INLINE_HTML_MESSAGES.theme, theme}`: restyle with
 *     the app's current tokens (light/dark, theme changes);
 *   - page → host `{type: INLINE_HTML_MESSAGES.size, height}`: the page's
 *     content height, whenever it changes, so the frame fits the page;
 *   - page → host `{type: INLINE_HTML_MESSAGES.link, url}`: the reader clicked
 *     an http(s) or mailto link; the page never navigates itself, which would
 *     leave the sandbox's CSP behind;
 *   - page → host `{type: INLINE_HTML_MESSAGES.prompt, text}`: the page called
 *     `cairnly.sendPrompt(text)` from a click, asking to put a follow-up in the
 *     composer. It is never sent on the reader's behalf, and a call without a
 *     user gesture (on load, from a timer) goes nowhere.
 *
 * Canvas cannot read CSS custom properties, so a chart library drawing on one
 * gets the theme from `cairnly.color(name, alpha?)` (`cairnly.color('--chart-1')` is
 * `#rrggbb`, `cairnly.color('--chart-1', 0.2)` an `rgba()` at that opacity), and
 * redraws on the window's `INLINE_HTML_THEME_EVENT`, which fires after each
 * restyle.
 *
 * The page also gets the design kit (`design-kit.ts`): SVG colour classes,
 * form styles and, unless it brings its own, an import map for its libraries.
 *
 * Pure (no DOM, no Node) so every client and node:test can import it.
 */

import { DESIGN_KIT_FORM_CSS, designKitImportMapTag, designKitSvgCss } from './design-kit.js';

export * from './design-kit.js';

export const SHOW_HTML_TOOL = 'show_html';

/** How the runtime's answer to a shown page starts; a sent-back page gets other words. */
const SHOWN_RESULT = 'Shown to the user';

export const INLINE_HTML_MIN_HEIGHT = 24;
/** Taller pages scroll inside the frame. */
export const INLINE_HTML_MAX_HEIGHT = 2000;

/**
 * The custom properties the host sets on the page's :root (the runtime's
 * `INLINE_HTML_THEME_TOKENS`): T3 Code's set for embedded HTML, so a page
 * written for either app reads the same names. As there, `--accent` is the
 * brand colour and `--accent-surface` the quiet tinted surface.
 */
export const INLINE_HTML_THEME_TOKENS = [
	'--background',
	'--foreground',
	'--muted',
	'--muted-foreground',
	'--card',
	'--card-foreground',
	'--popover',
	'--popover-foreground',
	'--secondary',
	'--secondary-foreground',
	'--border',
	'--input',
	'--ring',
	'--primary',
	'--primary-foreground',
	'--accent',
	'--accent-foreground',
	'--accent-surface',
	'--accent-surface-foreground',
	'--destructive',
	'--destructive-foreground',
	'--destructive-surface',
	'--warning',
	'--warning-foreground',
	'--warning-surface',
	'--success',
	'--success-foreground',
	'--info',
	'--info-foreground',
	'--code-background',
	'--code-foreground',
	'--chart-1',
	'--chart-2',
	'--chart-3',
	'--chart-4',
	'--chart-5',
	'--chart-6',
	'--radius',
	'--font-sans',
	'--font-mono',
] as const;

/**
 * The theme a page is previewed in (`preview_html`, drawn offscreen by the
 * desktop app, which has no live renderer theme to read there): the app's
 * default look in each mode, with T3 Code's chart palette.
 */
export const INLINE_HTML_PREVIEW_THEMES: Readonly<Record<'light' | 'dark', InlineHtmlTheme>> = {
	light: {
		appearance: 'light',
		variables: {
			'--background': '#ffffff', '--foreground': '#18181b', '--muted': '#f4f4f5', '--muted-foreground': '#71717a',
			'--card': '#ffffff', '--card-foreground': '#18181b', '--popover': '#ffffff', '--popover-foreground': '#18181b',
			'--secondary': '#f4f4f5', '--secondary-foreground': '#18181b', '--border': '#e4e4e7', '--input': '#e4e4e7',
			'--ring': '#a1a1aa', '--primary': '#2563eb', '--primary-foreground': '#ffffff', '--accent': '#2563eb',
			'--accent-foreground': '#ffffff', '--accent-surface': '#f4f4f5', '--accent-surface-foreground': '#18181b',
			'--destructive': '#dc2626', '--destructive-foreground': '#b91c1c', '--destructive-surface': '#fdecec',
			'--warning': '#d97706', '--warning-foreground': '#b45309', '--warning-surface': '#fef3c7',
			'--success': '#10b981', '--success-foreground': '#047857', '--info': '#3b82f6', '--info-foreground': '#1d4ed8',
			'--code-background': '#f4f4f5', '--code-foreground': '#18181b',
			'--chart-1': '#2563eb', '--chart-2': '#0d9488', '--chart-3': '#d97706', '--chart-4': '#9333ea',
			'--chart-5': '#e11d48', '--chart-6': '#65a30d',
			'--radius': '0.625rem', '--font-sans': 'system-ui, sans-serif', '--font-mono': 'ui-monospace, monospace',
		},
	},
	dark: {
		appearance: 'dark',
		variables: {
			'--background': '#0a0a0a', '--foreground': '#fafafa', '--muted': '#27272a', '--muted-foreground': '#a1a1aa',
			'--card': '#18181b', '--card-foreground': '#fafafa', '--popover': '#18181b', '--popover-foreground': '#fafafa',
			'--secondary': '#27272a', '--secondary-foreground': '#fafafa', '--border': 'rgba(255,255,255,0.1)',
			'--input': 'rgba(255,255,255,0.15)', '--ring': '#71717a', '--primary': '#3b82f6', '--primary-foreground': '#ffffff',
			'--accent': '#3b82f6', '--accent-foreground': '#ffffff', '--accent-surface': '#27272a',
			'--accent-surface-foreground': '#fafafa', '--destructive': '#ef4444', '--destructive-foreground': '#fca5a5',
			'--destructive-surface': '#2a1215', '--warning': '#f59e0b', '--warning-foreground': '#fcd34d',
			'--warning-surface': '#2a1f0a', '--success': '#10b981', '--success-foreground': '#34d399', '--info': '#3b82f6',
			'--info-foreground': '#60a5fa', '--code-background': '#18181b', '--code-foreground': '#fafafa',
			'--chart-1': '#3b82f6', '--chart-2': '#2dd4bf', '--chart-3': '#fbbf24', '--chart-4': '#c084fc',
			'--chart-5': '#fb7185', '--chart-6': '#a3e635',
			'--radius': '0.625rem', '--font-sans': 'system-ui, sans-serif', '--font-mono': 'ui-monospace, monospace',
		},
	},
};

export const INLINE_HTML_MESSAGES = {
	theme: 'cairnly-inline-html:theme',
	size: 'cairnly-inline-html:size',
	link: 'cairnly-inline-html:link',
	prompt: 'cairnly-inline-html:prompt',
	escape: 'cairnly-inline-html:escape',
} as const;

/** The event a page's window gets after the host restyles it (light/dark, a theme change). */
export const INLINE_HTML_THEME_EVENT = 'cairnly:theme';

/** The longest follow-up a page may put in the composer. */
export const INLINE_HTML_PROMPT_MAX = 4000;

export type InlineHtml = {
	/** The tool call's id: stable across streaming, completion and reload. */
	callId: string;
	title: string;
	html: string;
	/**
	 * The height the agent measured with `preview_html`, clamped: the reply
	 * holds that much room before the page reports its own height, so nothing
	 * below it moves when it loads. Absent on calls made before it existed.
	 */
	height?: number;
};

export type InlineHtmlTheme = {
	appearance: 'light' | 'dark';
	variables: Readonly<Record<string, string>>;
};

type ToolCallLike = {
	id?: string;
	name: string;
	state: string;
	args?: string;
	output?: string;
	isError?: boolean;
};

function shown(output: string | undefined): boolean {
	if (!output) return false;
	// Live output is the plain string; reloaded history may keep it JSON-encoded.
	return output.startsWith(SHOWN_RESULT) || output.startsWith(`"${SHOWN_RESULT}`);
}

/** The page a completed `show_html` call showed; null for any other call, a running one, or one sent back. */
export function parseInlineHtmlCall(call: ToolCallLike): InlineHtml | null {
	if (call.name !== SHOW_HTML_TOOL || call.state !== 'completed' || call.isError || !call.id) return null;
	if (!shown(call.output)) return null;
	let args: unknown;
	try {
		args = JSON.parse(call.args ?? '');
	} catch {
		return null;
	}
	if (!args || typeof args !== 'object') return null;
	const { title, html, height } = args as Record<string, unknown>;
	if (typeof html !== 'string' || !html.trim()) return null;
	return {
		callId: call.id,
		title: typeof title === 'string' && title.trim() ? title.trim() : 'Page',
		html,
		...(typeof height === 'number' && Number.isFinite(height) && height > 0
			? { height: clampInlineHtmlHeight(height) }
			: {}),
	};
}

export function clampInlineHtmlHeight(height: number): number {
	return Math.min(INLINE_HTML_MAX_HEIGHT, Math.max(INLINE_HTML_MIN_HEIGHT, Math.ceil(height)));
}

/** The content height a page reported, if `data` is a size message. */
export function readInlineHtmlSize(data: unknown): number | undefined {
	if (!data || typeof data !== 'object') return undefined;
	const { type, height } = data as Record<string, unknown>;
	return type === INLINE_HTML_MESSAGES.size && typeof height === 'number' && Number.isFinite(height) && height >= 0
		? height
		: undefined;
}

/** The link a reader clicked, if `data` is a link message for an http(s) or mailto URL. */
export function readInlineHtmlLink(data: unknown): string | undefined {
	if (!data || typeof data !== 'object') return undefined;
	const { type, url } = data as Record<string, unknown>;
	if (type !== INLINE_HTML_MESSAGES.link || typeof url !== 'string') return undefined;
	try {
		const parsed = new URL(url);
		return ['http:', 'https:', 'mailto:'].includes(parsed.protocol) ? parsed.href : undefined;
	} catch {
		return undefined;
	}
}

/** Whether `data` reports an Escape the page left unhandled (the host may close a large view). */
export function isInlineHtmlEscape(data: unknown): boolean {
	return !!data && typeof data === 'object' && (data as Record<string, unknown>).type === INLINE_HTML_MESSAGES.escape;
}

/** The follow-up a page asked to put in the composer, if `data` is a prompt message. */
export function readInlineHtmlPrompt(data: unknown): string | undefined {
	if (!data || typeof data !== 'object') return undefined;
	const { type, text } = data as Record<string, unknown>;
	if (type !== INLINE_HTML_MESSAGES.prompt || typeof text !== 'string') return undefined;
	const trimmed = text.trim();
	return trimmed && trimmed.length <= INLINE_HTML_PROMPT_MAX ? trimmed : undefined;
}

export function inlineHtmlThemeMessage(theme: InlineHtmlTheme) {
	return { type: INLINE_HTML_MESSAGES.theme, theme } as const;
}

/** A token's value as CSS: the app keeps colours as bare HSL channels (`240 10% 4%`). */
export function inlineHtmlTokenValue(raw: string): string {
	const value = raw.trim();
	return /^-?[\d.]+(?:deg)?\s+[\d.]+%\s+[\d.]+%(?:\s*\/\s*[\d.]+%?)?$/.test(value) ? `hsl(${value})` : value;
}

const BASE_CSS =
	'html{background:transparent;color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5;' +
	'-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;scrollbar-width:none}' +
	'html::-webkit-scrollbar{display:none}body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono)}';

function themeCss(theme: InlineHtmlTheme | undefined): string {
	if (!theme) return BASE_CSS;
	const declarations = Object.entries(theme.variables)
		.filter(([name]) => /^--[a-z0-9-]+$/.test(name))
		.map(([name, value]) => `${name}:${String(value).replace(/[;{}<>]/g, '')};`)
		.join('');
	return `:root{color-scheme:${theme.appearance === 'light' ? 'light' : 'dark'};${declarations}}${BASE_CSS}`;
}

// Runs in <head> before the page's own styles and scripts. Outside a frame
// (`preview_html` draws the page on its own, offscreen) it still sets up
// `cairnly` and the theme, with nobody to post to. It restyles its own
// <style> element rather than setting inline properties, so a page's later
// :root rules still win. Links: a trusted click on one is turned into a
// request to the host, except a jump to an anchor on this page; only absolute
// http(s) and mailto links go out, since a relative one would resolve against
// the sandbox page, the app's own origin. Size: what the
// page needs, measured on the root, posted whenever it changes. Prompts:
// `cairnly.sendPrompt(text)` posts only while the page has a user gesture. An
// Escape the reader pressed and the page left unhandled is reported, so the
// host can close a large view while focus is inside the page. Colours:
// `cairnly.color` paints a theme token onto a 1px canvas and reads the pixel
// back, so what it returns is plain hex or rgba whatever syntax the theme
// uses (Chromium keeps oklch() as oklch() through fillStyle, which chart
// libraries cannot parse), and a restyle tells the page to redraw. A value
// the canvas rejects keeps both of two different sentinels and comes back as
// written; currentColor is resolved against the page root first, since a
// detached canvas has no colour of its own.
const BOOTSTRAP_SCRIPT = `(function(){var P=window.parent;if(P===window)P={postMessage:function(){}};var s=document.getElementById("cairnly-inline-theme"),B=${JSON.stringify(BASE_CSS)};function a(t){if(!s||!t||typeof t!=="object"||!t.variables||typeof t.variables!=="object")return;var c=":root{color-scheme:"+(t.appearance==="light"?"light":"dark")+";";for(var k in t.variables){if(/^--[a-z0-9-]+$/.test(k))c+=k+":"+String(t.variables[k]).replace(/[;{}<>]/g,"")+";";}s.textContent=c+"}"+B;if(typeof Event==="function"&&window.dispatchEvent)window.dispatchEvent(new Event(${JSON.stringify(INLINE_HTML_THEME_EVENT)}));}window.addEventListener("message",function(e){var d=e.data;if(e.source===P&&d&&d.type===${JSON.stringify(INLINE_HTML_MESSAGES.theme)})a(d.theme);});document.addEventListener("click",function(e){if(!e.isTrusted)return;var p=e.composedPath(),l=null,u;for(var i=0;i<p.length;i++){if(p[i]&&p[i].matches&&p[i].matches("a[href]")){l=p[i];break;}}if(!l)return;try{u=new URL(l.getAttribute("href"),document.baseURI);}catch(x){e.preventDefault();return;}if(u.hash&&u.href.split("#")[0]===location.href.split("#")[0])return;e.preventDefault();if(/^(?:https?:[/][/]|mailto:)/i.test(l.getAttribute("href").trim()))P.postMessage({type:${JSON.stringify(INLINE_HTML_MESSAGES.link)},url:u.href},"*");},true);var h=-1;function z(){var r=document.documentElement,v=Math.ceil(r.scrollHeight>r.clientHeight?r.scrollHeight:r.getBoundingClientRect().height);if(v===h)return;h=v;P.postMessage({type:${JSON.stringify(INLINE_HTML_MESSAGES.size)},height:v},"*");}if(window.ResizeObserver){var o=new ResizeObserver(z);o.observe(document.documentElement);document.addEventListener("DOMContentLoaded",function(){if(document.body)o.observe(document.body);z();});}window.addEventListener("load",z);document.addEventListener("keydown",function(e){if(e.key==="Escape"&&e.isTrusted&&!e.defaultPrevented)P.postMessage({type:${JSON.stringify(INLINE_HTML_MESSAGES.escape)}},"*");});setTimeout(z,0);window.cairnly=Object.freeze({sendPrompt:function(t){var g=navigator.userActivation;if(typeof t!=="string"||!(t=t.trim())||t.length>${INLINE_HTML_PROMPT_MAX}||(g&&!g.isActive))return false;P.postMessage({type:${JSON.stringify(INLINE_HTML_MESSAGES.prompt)},text:t},"*");return true;},color:function(n,o){if(typeof n!=="string")return"";n=n.trim();if(n.indexOf("--")!==0)n="--"+n;if(!/^--[a-z0-9-]+$/.test(n))return"";var r=getComputedStyle(document.documentElement),v=r.getPropertyValue(n).trim();if(!v)return"";v=v.replace(/currentcolor/gi,r.color);var c=document.createElement("canvas");c.width=c.height=1;var x=c.getContext("2d",{willReadFrequently:true});if(!x)return v;x.fillStyle="#000";x.fillStyle=v;var k=x.fillStyle;x.fillStyle="#fff";x.fillStyle=v;if(k==="#000000"&&x.fillStyle==="#ffffff")return v;x.clearRect(0,0,1,1);x.fillRect(0,0,1,1);var d=x.getImageData(0,0,1,1).data,a=d[3]/255;if(typeof o==="number"&&o>=0&&o<=1)a*=o;else if(a===1)return"#"+((1<<24)|(d[0]<<16)|(d[1]<<8)|d[2]).toString(16).slice(1);return"rgba("+d[0]+","+d[1]+","+d[2]+","+Math.round(a*1000)/1000+")";}});})();`;

/**
 * Comments, raw text and template contents blanked to the same length, so
 * offsets still line up and a `<head>` inside a script or comment is not taken
 * for the real one.
 */
function blankNonMarkup(html: string): string {
	return html.replace(
		/<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|template)\b[\s\S]*?(?:<\/\1\s*>|$)|<plaintext\b[\s\S]*$/gi,
		(match) => ' '.repeat(match.length),
	);
}

/** The page with the theme sheet, design kit and bootstrap script at the very start of its `<head>`. */
export function injectInlineHtmlBootstrap(html: string, theme?: InlineHtmlTheme): string {
	const scan = blankNonMarkup(html);
	const markup = [
		/<meta\s[^>]*charset/i.test(scan.slice(0, 4096)) ? '' : '<meta charset="utf-8">',
		`<style id="cairnly-inline-theme">${themeCss(theme).replace(/<\//g, '<\\/')}</style>`,
		`<style id="cairnly-inline-kit">${designKitSvgCss(':root')}${DESIGN_KIT_FORM_CSS}</style>`,
		// Browsers take one import map, and only before any module script: a
		// page with its own keeps it.
		/<script\b[^>]*\btype\s*=\s*["']?importmap/i.test(html) ? '' : designKitImportMapTag(),
		`<script>${BOOTSTRAP_SCRIPT}</script>`,
	].join('');
	const headOpen = /<head(?:\s[^>]*)?>/i.exec(scan);
	if (headOpen) {
		const at = headOpen.index + headOpen[0].length;
		return html.slice(0, at) + markup + html.slice(at);
	}
	const htmlOpen = /<html(?:\s[^>]*)?>/i.exec(scan);
	if (htmlOpen) {
		const at = htmlOpen.index + htmlOpen[0].length;
		return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
	}
	const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
	if (doctype) {
		const at = doctype[0].length;
		return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
	}
	return `<!doctype html><head>${markup}</head>${html}`;
}
