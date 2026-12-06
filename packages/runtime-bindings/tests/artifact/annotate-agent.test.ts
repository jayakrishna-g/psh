import test from 'node:test';
import assert from 'node:assert/strict';

import {
	ANNOTATE_MESSAGES,
	parseArtifactElementPick,
	posterArtifactDocument,
	reactArtifactDocument,
	slidesArtifactDocument,
	withAnnotateAgent,
} from '../../src/artifact/index.js';

const COMPONENT = 'export default () => <p/>;';

function pick(overrides: Record<string, unknown> = {}) {
	return {
		type: ANNOTATE_MESSAGES.pick,
		tag: 'h1',
		text: '  Growth   doubled\n in Q3 ',
		attributes: { class: 'text-9xl', onclick: 'alert(1)', title: '' },
		index: 0,
		count: 2,
		source: { line: 12, tag: 'h1', exact: true },
		slide: 3,
		rect: { x: 10, y: 20, width: 300, height: 80 },
		...overrides,
	};
}

test('annotatable module pages compile JSX in dev mode, stamp source lines and carry the agent', () => {
	for (const build of [reactArtifactDocument, slidesArtifactDocument, posterArtifactDocument]) {
		const plain = build('export default [() => <p/>];', 'A');
		const annotatable = build('export default [() => <p/>];', 'A', { annotatable: true });

		assert.match(plain, /production: true,/);
		assert.doesNotMatch(plain, /cairnly-artifact-annotate/, 'pages for Cairnly web carry no agent');
		assert.match(annotatable, /production: false,/);
		assert.match(annotatable, /compiled\.code\.replace\(\/\(\["'\]\)react\\\/jsx-dev-runtime\\1\/g/);
		assert.match(annotatable, /'data-cairnly-src': String\(source\.lineNumber\)/);
		assert.match(annotatable, /<script data-cairnly-annotate>/);
		assert.match(annotatable, /var REQUIRE_SOURCE = true;/, 'module pages only pick what the artifact wrote');
		assert.ok(annotatable.indexOf('<script data-cairnly-annotate>') < annotatable.lastIndexOf('</body>'));
	}
});

test('decks mark the current slide and their own controls for the agent', () => {
	const html = slidesArtifactDocument(COMPONENT);
	assert.match(html, /'data-cairnly-slide': index \+ 1, style: \{ display: 'contents' \}/);
	assert.match(html, /className: 'cairnly-bar', 'data-cairnly-chrome': ''/);
	assert.match(html, /className: 'cairnly-notes', 'data-cairnly-chrome': ''/);
});

test('HTML artifacts get the agent before their closing body, or at the end', () => {
	const page = '<!doctype html><body><p>a</p><script>"</body>"</script></body></html>';
	const withAgent = withAnnotateAgent(page);
	assert.match(withAgent, /var REQUIRE_SOURCE = false;/);
	assert.ok(withAgent.endsWith('</script>\n</body></html>'), 'injected before the last </body>');
	assert.ok(withAnnotateAgent('<p>fragment</p>').startsWith('<p>fragment</p>\n<script data-cairnly-annotate>'));
});

test('picks from the sandbox are validated and bounded', () => {
	assert.deepEqual(parseArtifactElementPick(pick()), {
		tag: 'h1',
		text: 'Growth doubled in Q3',
		attributes: { class: 'text-9xl' },
		index: 0,
		count: 2,
		source: { line: 12, tag: 'h1', exact: true },
		slide: 3,
		rect: { x: 10, y: 20, width: 300, height: 80 },
	});

	const loose = parseArtifactElementPick(
		pick({ text: 'x'.repeat(5000), index: 7, source: { line: 0 }, slide: -1, rect: { x: 1, y: 2, width: -5, height: 4 } }),
	);
	assert.equal(loose?.text.length, 300);
	assert.equal(loose?.index, -1, 'an index outside the count is dropped');
	assert.equal(loose?.source, null);
	assert.equal(loose?.slide, null);
	assert.equal(loose?.rect.width, 0);
	assert.equal(parseArtifactElementPick(pick({ source: { line: 4, tag: '<script>' } }))?.source?.tag, 'h1');

	for (const bad of [
		null,
		'pick',
		pick({ type: ANNOTATE_MESSAGES.ready }),
		pick({ tag: 'H1 onload=x' }),
		pick({ tag: 7 }),
		pick({ rect: { x: 'a', y: 0, width: 1, height: 1 } }),
		pick({ rect: null }),
	]) {
		assert.equal(parseArtifactElementPick(bad), null, JSON.stringify(bad));
	}
});
