import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
	INLINE_HTML_MESSAGES,
	INLINE_HTML_THEME_EVENT,
	INLINE_HTML_THEME_TOKENS,
	INLINE_HTML_PREVIEW_THEMES,
	clampInlineHtmlHeight,
	injectInlineHtmlBootstrap,
	inlineHtmlThemeMessage,
	inlineHtmlTokenValue,
	DESIGN_KIT_COLOR_CLASSES,
	DESIGN_KIT_IMPORTS,
	designKitSvgCss,
	parseInlineHtmlCall,
	readInlineHtmlLink,
	readInlineHtmlPrompt,
	isInlineHtmlEscape,
	readInlineHtmlSize,
	type InlineHtmlTheme,
} from '../../src/chat/inline-html.js';
import { buildTimeline } from '../../src/chat/timeline.js';

const PAGE = '<!doctype html><html><head><title>Chart</title></head><body><p>hi</p></body></html>';
const SHOWN = 'Shown to the user above your reply. Do not restate or announce it; add only what the page does not say.';

function call(overrides: Record<string, unknown> = {}) {
	return {
		type: 'tool_call' as const,
		id: 'call_1',
		name: 'show_html',
		args: JSON.stringify({ title: 'Latency', html: PAGE }),
		state: 'completed' as const,
		output: SHOWN,
		...overrides,
	};
}

const DARK: InlineHtmlTheme = { appearance: 'dark', variables: { '--background': 'hsl(240 10% 4%)', '--chart-1': 'red' } };

test('a completed show_html call is the page it showed', () => {
	assert.deepEqual(parseInlineHtmlCall(call()), { callId: 'call_1', title: 'Latency', html: PAGE });
	// Reloaded history keeps Python's json.dumps of the args and may quote the output.
	const reloaded = call({ args: '{"title": "Latency", "html": "<p>x</p>"}', output: JSON.stringify(SHOWN) });
	assert.equal(parseInlineHtmlCall(reloaded)?.html, '<p>x</p>');
});

test('a shown page carries the height it was previewed at, clamped', () => {
	const withHeight = (height: unknown) =>
		parseInlineHtmlCall(call({ args: JSON.stringify({ title: 'Latency', html: PAGE, height }) }));

	assert.equal(withHeight(312)?.height, 312);
	assert.equal(withHeight(99_999)?.height, 2000);
	assert.equal(withHeight(3)?.height, 24);
	// Older calls and nonsense carry none: the frame waits for the page's own size.
	assert.equal(withHeight(undefined)?.height, undefined);
	assert.equal(withHeight('tall')?.height, undefined);
	assert.equal(withHeight(-1)?.height, undefined);
});

test('previews are themed with every token a page is told about', () => {
	for (const mode of ['light', 'dark'] as const) {
		const theme = INLINE_HTML_PREVIEW_THEMES[mode];
		assert.equal(theme.appearance, mode);
		assert.deepEqual(Object.keys(theme.variables).sort(), [...INLINE_HTML_THEME_TOKENS].sort());
	}
});

test('running, failed, sent-back and other calls are not pages', () => {
	assert.equal(parseInlineHtmlCall(call({ state: 'running', output: undefined })), null);
	assert.equal(parseInlineHtmlCall(call({ isError: true })), null);
	assert.equal(parseInlineHtmlCall(call({ output: 'The page uses a viewport-height unit (100vh).' })), null);
	assert.equal(parseInlineHtmlCall(call({ name: 'create_artifact' })), null);
	assert.equal(parseInlineHtmlCall(call({ args: '{"title":"x"' })), null);
	assert.equal(parseInlineHtmlCall(call({ args: '{"title":"x","html":"  "}' })), null);
});

test('buildTimeline lifts a shown page out of the work around it', () => {
	const timeline = buildTimeline([
		{ type: 'text', content: 'Let me chart it.' },
		{ type: 'tool_call', id: 'a', name: 'execute', args: '{"command":"ls"}', state: 'completed', output: '' },
		call(),
		{ type: 'tool_call', id: 'b', name: 'read_file', args: '{"path":"a"}', state: 'completed', output: '' },
		{ type: 'text', content: 'p95 doubled in eu-west.' },
	]);

	assert.deepEqual(
		timeline.map((item) => item.kind),
		['text', 'activity-group', 'inline-html', 'activity-group', 'text'],
	);
	assert.deepEqual(timeline[2], { kind: 'inline-html', callId: 'call_1', title: 'Latency', html: PAGE });
});

test('while it runs a show_html call is an ordinary step', () => {
	const timeline = buildTimeline([call({ state: 'running', output: undefined, args: '{"title":"Lat' })]);

	assert.equal(timeline.length, 1);
	assert.equal(timeline[0]?.kind, 'activity-group');
});

test('the bootstrap goes first in the real head', () => {
	const page = '<!doctype html><html><head><!-- <head> --><script>var s="<head>";</script></head><body></body></html>';
	const injected = injectInlineHtmlBootstrap(page, DARK);

	const at = injected.indexOf('<meta charset="utf-8"><style id="cairnly-inline-theme">');
	assert.equal(injected.slice(0, at), '<!doctype html><html><head>');
	assert.ok(injected.endsWith('<!-- <head> --><script>var s="<head>";</script></head><body></body></html>'));
	assert.match(injected, /:root\{color-scheme:dark;--background:hsl\(240 10% 4%\);--chart-1:red;\}/);
});

test('pages without a head or html element still get the bootstrap', () => {
	assert.match(injectInlineHtmlBootstrap('<html><body>x</body></html>'), /^<html><head><meta charset="utf-8"><style/);
	assert.match(injectInlineHtmlBootstrap('<!DOCTYPE html><p>x</p>'), /^<!DOCTYPE html><head>.*<\/head><p>x<\/p>$/s);
	assert.match(injectInlineHtmlBootstrap('<svg></svg>'), /^<!doctype html><head>.*<\/head><svg><\/svg>$/s);
	// A page that sets its own charset keeps it alone.
	assert.doesNotMatch(injectInlineHtmlBootstrap('<head><meta charset="utf-8"></head>'), /<meta charset="utf-8"><style/);
});

test('theme values cannot break out of the sheet', () => {
	const injected = injectInlineHtmlBootstrap(PAGE, {
		appearance: 'light',
		variables: { '--foreground': 'red;}</style><script>alert(1)</script>', 'bad name': 'x' },
	});

	assert.doesNotMatch(injected, /alert\(1\)<\/script>/);
	assert.doesNotMatch(injected, /bad name/);
	assert.match(injected, /color-scheme:light/);
});

test('app colours kept as HSL channels become CSS colours; other values pass', () => {
	assert.equal(inlineHtmlTokenValue(' 240 10% 4% '), 'hsl(240 10% 4%)');
	assert.equal(inlineHtmlTokenValue('221 55% 65% / 50%'), 'hsl(221 55% 65% / 50%)');
	assert.equal(inlineHtmlTokenValue('#0b0d12'), '#0b0d12');
	assert.equal(inlineHtmlTokenValue('0.5rem'), '0.5rem');
});

test('messages from the page are read strictly', () => {
	assert.equal(readInlineHtmlSize({ type: INLINE_HTML_MESSAGES.size, height: 321.5 }), 321.5);
	assert.equal(readInlineHtmlSize({ type: INLINE_HTML_MESSAGES.size, height: 'big' }), undefined);
	assert.equal(readInlineHtmlSize({ type: 'other', height: 1 }), undefined);
	assert.equal(readInlineHtmlLink({ type: INLINE_HTML_MESSAGES.link, url: 'https://example.com/a' }), 'https://example.com/a');
	assert.equal(readInlineHtmlLink({ type: INLINE_HTML_MESSAGES.link, url: 'mailto:a@b.c' }), 'mailto:a@b.c');
	assert.equal(readInlineHtmlLink({ type: INLINE_HTML_MESSAGES.link, url: 'javascript:alert(1)' }), undefined);
	assert.equal(readInlineHtmlLink({ type: INLINE_HTML_MESSAGES.link, url: 'file:///etc/passwd' }), undefined);
	assert.equal(clampInlineHtmlHeight(3), 24);
	assert.equal(clampInlineHtmlHeight(120.2), 121);
	assert.equal(clampInlineHtmlHeight(99_999), 2000);
});

/** Runs the injected bootstrap against a stand-in window and document. */
function runBootstrap(theme?: InlineHtmlTheme, { topLevel = false } = {}) {
	const activation = { isActive: false };
	const injected = injectInlineHtmlBootstrap(PAGE, theme);
	const script = /<script>(\(function\(\)\{var P=window\.parent[\s\S]*?)<\/script>/.exec(injected)?.[1];
	assert.ok(script);
	const sheet = { textContent: /<style id="cairnly-inline-theme">([\s\S]*?)<\/style>/.exec(injected)?.[1] ?? '' };
	const posted: unknown[] = [];
	// The script runs in another realm: copy what it posts into this one.
	const parent = { postMessage: (message: unknown) => posted.push(JSON.parse(JSON.stringify(message))) };
	const listeners: Record<string, Array<(event: unknown) => void>> = {};
	const on = (type: string, listener: (event: unknown) => void) => (listeners[type] ??= []).push(listener);
	const root = { scrollHeight: 240, clientHeight: 240, getBoundingClientRect: () => ({ height: 240 }) };
	const timers: Array<() => void> = [];
	const dispatched: string[] = [];
	const window: Record<string, unknown> = {
		parent,
		addEventListener: on,
		dispatchEvent: (event: { type: string }) => dispatched.push(event.type),
	};
	// A page loaded on its own is its own parent.
	if (topLevel) window.parent = window;
	// Computed tokens, and a 1px canvas that paints a colour it knows the way a
	// browser does (oklch stays oklch through fillStyle; the pixel is plain RGBA).
	const computed: Record<string, string> = {
		'--chart-1': ' oklch(0.588 0.217 264) ',
		'--border': 'oklch(1 0 0 / 10%)',
		'--radius': '8px',
		'--sentinel': '#010203',
		'--ink': 'currentColor',
	};
	const pixels: Record<string, number[]> = {
		'oklch(0.588 0.217 264)': [60, 131, 246, 255],
		'oklch(1 0 0 / 10%)': [255, 255, 255, 26],
		'#010203': [1, 2, 3, 255],
		'rgb(250, 250, 250)': [250, 250, 250, 255],
	};
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => {
			let fill = '#000000';
			let painted = [0, 0, 0, 0];
			return {
				get fillStyle() {
					return fill;
				},
				set fillStyle(value: string) {
					if (value in pixels) fill = value;
					else if (value === '#000') fill = '#000000';
					else if (value === '#fff') fill = '#ffffff';
				},
				clearRect: () => (painted = [0, 0, 0, 0]),
				fillRect: () => (painted = pixels[fill] ?? [1, 2, 3, 255]),
				getImageData: () => ({ data: painted }),
			};
		},
	};
	const context = vm.createContext({
		window,
		location: { href: 'app://cairnly/artifact-sandbox.html' },
		document: {
			getElementById: (id: string) => (id === 'cairnly-inline-theme' ? sheet : null),
			addEventListener: on,
			createElement: (tag: string) => (tag === 'canvas' ? canvas : null),
			documentElement: root,
			baseURI: 'app://cairnly/artifact-sandbox.html',
		},
		getComputedStyle: () => ({ color: 'rgb(250, 250, 250)', getPropertyValue: (name: string) => computed[name] ?? '' }),
		Event: class {
			constructor(readonly type: string) {}
		},
		URL,
		navigator: { userActivation: activation },
		setTimeout: (fn: () => void) => timers.push(fn),
	});
	vm.runInContext(script, context);
	timers.forEach((fn) => fn());
	const fire = (type: string, event: unknown) => listeners[type]?.forEach((listener) => listener(event));
	return { sheet, posted, parent, root, fire, window, activation, dispatched };
}

function linkClick(href: string) {
	const anchor = { matches: (selector: string) => selector === 'a[href]', getAttribute: () => href };
	const event = { isTrusted: true, defaultPrevented: false, composedPath: () => [anchor], preventDefault() { this.defaultPrevented = true; } };
	return event;
}

test('the page reports its height once per change', () => {
	const page = runBootstrap(DARK);
	assert.deepEqual(page.posted, [{ type: INLINE_HTML_MESSAGES.size, height: 240 }]);

	page.fire('load', {});
	page.root.scrollHeight = 400.2;
	page.fire('load', {});

	assert.deepEqual(page.posted.at(-1), { type: INLINE_HTML_MESSAGES.size, height: 401 });
	assert.equal(page.posted.length, 2);
});

test('the page restyles itself from the host theme only', () => {
	const page = runBootstrap(DARK);
	const light = inlineHtmlThemeMessage({ appearance: 'light', variables: { '--background': '#fff' } });

	page.fire('message', { source: {}, data: light });
	assert.match(page.sheet.textContent, /color-scheme:dark/);

	page.fire('message', { source: page.parent, data: light });
	assert.match(page.sheet.textContent, /^:root\{color-scheme:light;--background:#fff;\}html\{/);
	// Once per restyle, so a canvas chart can redraw in the new colours.
	assert.deepEqual(page.dispatched, [INLINE_HTML_THEME_EVENT]);
});

test('outside a frame the page still gets cairnly and its theme, and posts nowhere', () => {
	const page = runBootstrap(DARK, { topLevel: true });
	const cairnly = page.window.cairnly as { color: (name: string) => string; sendPrompt: (text: string) => boolean };

	assert.equal(cairnly.color('--chart-1'), '#3c83f6');
	page.activation.isActive = true;
	assert.equal(cairnly.sendPrompt('Explain'), true);
	assert.deepEqual(page.posted, []);
});

test('a page reads theme colours a canvas can draw with', () => {
	const page = runBootstrap(DARK);
	const cairnly = page.window.cairnly as { color: (name: unknown, alpha?: number) => string };

	// Plain hex whatever syntax the theme uses, so any chart library parses it.
	assert.equal(cairnly.color('--chart-1'), '#3c83f6');
	assert.equal(cairnly.color('chart-1'), '#3c83f6');
	assert.equal(cairnly.color('--chart-1', 0.2), 'rgba(60,131,246,0.2)');
	assert.equal(cairnly.color('--border'), 'rgba(255,255,255,0.102)');
	// A real colour that happens to equal a sentinel still gets its opacity.
	assert.equal(cairnly.color('--sentinel', 0.5), 'rgba(1,2,3,0.5)');
	// currentColor is the page's text colour, not a detached canvas's black.
	assert.equal(cairnly.color('--ink'), '#fafafa');
	// Not a colour: the value as it is. Unknown or malformed: nothing.
	assert.equal(cairnly.color('--radius'), '8px');
	assert.equal(cairnly.color('--missing'), '');
	assert.equal(cairnly.color('--x;}body{'), '');
	assert.equal(cairnly.color(7), '');
});

test('link clicks become requests to the host and never navigate the frame', () => {
	const page = runBootstrap(DARK);
	page.posted.length = 0;

	const external = linkClick('https://example.com/docs');
	page.fire('click', external);
	const script = linkClick('javascript:alert(1)');
	page.fire('click', script);
	const anchor = linkClick('#details');
	page.fire('click', anchor);
	// Relative links would resolve against the sandbox page, the app's own origin.
	const relative = linkClick('/settings');
	page.fire('click', relative);

	assert.deepEqual(page.posted, [{ type: INLINE_HTML_MESSAGES.link, url: 'https://example.com/docs' }]);
	assert.equal(external.defaultPrevented, true);
	assert.equal(script.defaultPrevented, true);
	assert.equal(relative.defaultPrevented, true);
	// A jump within the page stays in the page.
	assert.equal(anchor.defaultPrevented, false);
});

test('a page puts a follow-up in the composer only from a user gesture', () => {
	const page = runBootstrap(DARK);
	page.posted.length = 0;
	const cairnly = page.window.cairnly as { sendPrompt: (text: unknown) => boolean };

	// On load or from a timer: nothing goes out.
	assert.equal(cairnly.sendPrompt('Explain eu-west'), false);
	page.activation.isActive = true;
	assert.equal(cairnly.sendPrompt('   '), false);
	assert.equal(cairnly.sendPrompt('x'.repeat(4001)), false);
	assert.equal(cairnly.sendPrompt(42), false);
	assert.equal(cairnly.sendPrompt('  Explain eu-west at 240ms  '), true);

	assert.deepEqual(page.posted, [{ type: INLINE_HTML_MESSAGES.prompt, text: 'Explain eu-west at 240ms' }]);
	assert.ok(Object.isFrozen(cairnly));
});

test('prompt messages are read strictly', () => {
	assert.equal(readInlineHtmlPrompt({ type: INLINE_HTML_MESSAGES.prompt, text: ' Why? ' }), 'Why?');
	assert.equal(readInlineHtmlPrompt({ type: INLINE_HTML_MESSAGES.prompt, text: '' }), undefined);
	assert.equal(isInlineHtmlEscape({ type: INLINE_HTML_MESSAGES.escape }), true);
	assert.equal(isInlineHtmlEscape({ type: INLINE_HTML_MESSAGES.prompt }), false);
	assert.equal(isInlineHtmlEscape(null), false);
	assert.equal(readInlineHtmlPrompt({ type: INLINE_HTML_MESSAGES.prompt, text: 'x'.repeat(4001) }), undefined);
	assert.equal(readInlineHtmlPrompt({ type: INLINE_HTML_MESSAGES.link, text: 'Why?' }), undefined);
});

test('pages get the design kit and an import map unless they bring their own', () => {
	const injected = injectInlineHtmlBootstrap(PAGE, DARK);
	assert.match(injected, /<style id="cairnly-inline-kit">[^<]*:root \.c-blue\{--c:var\(--chart-1\)\}/);
	assert.match(injected, /accent-color:var\(--primary\)/);
	const map = /<script type="importmap">([^<]*)<\/script>/.exec(injected);
	assert.ok(map);
	assert.deepEqual(JSON.parse(map[1]!).imports, DESIGN_KIT_IMPORTS);
	// Only from esm.sh, which the sandbox allows, at pinned versions.
	for (const url of Object.values(DESIGN_KIT_IMPORTS)) assert.match(url, /^https:\/\/esm\.sh\/[\w.-]+@\d/);

	const own = '<html><head><script type="importmap">{"imports":{"x":"https://esm.sh/x"}}</script></head></html>';
	const withOwn = injectInlineHtmlBootstrap(own, DARK);
	assert.equal(withOwn.match(/type="importmap"/g)?.length, 1);
	// The kit and bootstrap still come first, so the page's map is still before any module.
	assert.ok(withOwn.indexOf('cairnly-inline-kit') < withOwn.indexOf('"x":'));
});

/** Selectors-4 specificity [ids, classes, types] of one complex selector. */
function specificity(selector: string): [number, number, number] {
	let ids = 0, classes = 0, types = 0;
	let rest = selector;
	// :where() counts nothing; :is() and :not() count their most specific argument.
	for (;;) {
		const match = /:(where|is|not)\(/.exec(rest);
		if (!match) break;
		let depth = 1, end = match.index + match[0].length;
		while (depth) {
			depth += rest[end] === '(' ? 1 : rest[end] === ')' ? -1 : 0;
			end += 1;
		}
		const inner = rest.slice(match.index + match[0].length, end - 1);
		if (match[1] !== 'where') {
			const best = inner.split(/,(?![^(]*\))/).map(specificity).sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2])[0]!;
			ids += best[0]; classes += best[1]; types += best[2];
		}
		rest = rest.slice(0, match.index) + ' ' + rest.slice(end);
	}
	ids += (rest.match(/#[\w-]+/g) ?? []).length;
	classes += (rest.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g) ?? []).length;
	types += (rest.match(/(?:^|[\s>+~])([a-z][\w-]*)/gi) ?? []).length;
	return [ids, classes, types];
}

test('svg helpers beat colour classes, and colour classes beat the default text colour', () => {
	const rules = designKitSvgCss('.cairnly-inline-svg').split('}').filter(Boolean).map((rule) => {
		const [selectors, body] = rule.split('{') as [string, string];
		return { selectors: selectors.split(/,(?![^(]*\))/), body };
	});
	const strongest = (pick: (rule: { selectors: string[]; body: string }) => boolean) =>
		rules.filter(pick).flatMap((rule) => rule.selectors.map(specificity)).sort((a, b) => b[1] - a[1] || b[2] - a[2])[0]!;
	const weakest = (pick: (rule: { selectors: string[]; body: string }) => boolean) =>
		rules.filter(pick).flatMap((rule) => rule.selectors.map(specificity)).sort((a, b) => a[1] - b[1] || a[2] - b[2])[0]!;
	const beats = (a: number[], b: number[]) => a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));

	const shapeTint = strongest((rule) => rule.selectors.some((s) => s.includes(':is(rect,circle,ellipse,polygon,path)')));
	const textTint = strongest((rule) => rule.selectors.some((s) => /c-blue.*text/.test(s)));
	const defaultText = strongest((rule) => rule.selectors.some((s) => s.endsWith('svg text:where(:not([fill]))')));
	for (const helper of ['line', 'box', 't', 'ts', 'th']) {
		const own = weakest((rule) => rule.selectors.some((s) => s.endsWith(`.${helper}.${helper}`)));
		// `<path class="line">` inside `<g class="c-blue">` stays a muted line.
		assert.ok(beats(own, shapeTint), `.${helper} ${own} vs shape tint ${shapeTint}`);
		assert.ok(beats(own, textTint), `.${helper} ${own} vs text tint ${textTint}`);
	}
	// Unclassed text in a coloured group takes the group's shade.
	assert.ok(beats(textTint, defaultText), `${textTint} vs ${defaultText}`);
	assert.deepEqual(specificity('.a :is(.b,.c) path:where(:not([fill]))'), [0, 2, 1]);
});

test('svg colour classes are scoped and leave explicitly coloured elements alone', () => {
	const css = designKitSvgCss('.cairnly-inline-svg');
	for (const name of DESIGN_KIT_COLOR_CLASSES) assert.ok(css.includes(`.cairnly-inline-svg .${name}{--c:`), name);
	assert.match(css, /\.cairnly-inline-svg svg text:where\(:not\(\[fill\]\)\)\{fill:var\(--foreground\)\}/);
	// Text in a box or a coloured group never takes on the group's outline.
	assert.match(css, /\.cairnly-inline-svg svg text:not\(\[stroke\]\)\{stroke:none\}/);
	assert.match(css, /\.cairnly-inline-svg \.ts\.ts\{[^}]*stroke:none/);
	// A shape's own fill or stroke survives a coloured group or class.
	const shapeRules = css.split('}').filter((rule) => rule.includes(':is(rect,circle,ellipse,polygon,path)'));
	assert.ok(shapeRules.length > 0);
	for (const rule of shapeRules) {
		const [selectors, body] = rule.split('{') as [string, string];
		for (const property of ['fill', 'stroke']) {
			if (!body.startsWith(`${property}:`)) continue;
			// In :where(), so the check adds no specificity and the helpers still win.
			for (const selector of selectors.split(/,(?![^(]*\))/)) assert.ok(selector.endsWith(`:where(:not([${property}]))`), selector);
		}
	}
	// Every rule is under the scope: nothing leaks into the app around the block.
	for (const rule of css.split('}').filter(Boolean)) {
		const selectors = rule.split('{')[0]!;
		for (const selector of selectors.split(/,(?![^(]*\))/)) assert.ok(selector.startsWith('.cairnly-inline-svg '), selector);
	}
});
