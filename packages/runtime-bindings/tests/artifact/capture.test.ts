import test from 'node:test';
import assert from 'node:assert/strict';

import {
	ARTIFACT_MIN_FONT_PX,
	ARTIFACT_PROBE_SCRIPT,
	artifactPage,
	posterArtifactDocument,
	reactArtifactDocument,
	slidesArtifactDocument,
} from '../../src/artifact/index.js';

const DECK = 'export default [() => <h1>One</h1>, () => <h1>Two</h1>];';
const COMPONENT = 'export default () => <p/>;';

test('capture pages stamp source lines without carrying the annotate agent', () => {
	for (const build of [reactArtifactDocument, slidesArtifactDocument, posterArtifactDocument]) {
		const html = build(build === slidesArtifactDocument ? DECK : COMPONENT, 'A', { capture: {} });

		assert.match(html, /<html lang="en" data-cairnly-capture="">/, 'the probe knows a module page by this mark');
		assert.match(html, /production: false,/);
		assert.match(html, /'data-cairnly-src': String\(source\.lineNumber\)/);
		assert.doesNotMatch(html, /<script data-cairnly-annotate>/);
	}
	assert.doesNotMatch(reactArtifactDocument(COMPONENT), /data-cairnly-capture/, 'pages for people are unchanged');
});

test('a captured deck is an overview sheet of every slide, or one slide at full size, without the deck around it', () => {
	const sheet = slidesArtifactDocument(DECK, 'Deck', { capture: {} });
	const one = slidesArtifactDocument(DECK, 'Deck', { capture: { slide: 2 } });

	for (const html of [sheet, one]) {
		assert.doesNotMatch(html, /requestFullscreen|cairnly-bar|h\(Stage/, 'no controls, notes or scaled stage');
		assert.match(html, /must export a non-empty array of slide components/);
		assert.match(html, /function Canvas\(/);
	}
	assert.match(sheet, /const only = null;/);
	assert.match(sheet, /h\(Sheet, \{ width: 1920, height: 1080, items: slides\.map/);
	assert.match(one, /const only = 2;/);
	assert.match(one, /There is no slide ' \+ only \+ ': the deck has '/);
});

test('a captured poster draws its canvas at its real size', () => {
	const html = posterArtifactDocument('export const size = "a4";\nexport default () => <p/>;', 'Poster', { capture: {} });

	assert.match(html, /h\(Canvas, \{ width: size\.width, height: size\.height \}/);
	assert.doesNotMatch(html, /h\(Stage/);
	assert.match(posterArtifactDocument(COMPONENT), /h\(Stage, \{ width: size\.width, height: size\.height, padding: 32 \}/);
});

test('artifactPage builds the sandbox page for each code kind and nothing for Markdown', () => {
	const page = '<!doctype html><p>hi</p>';

	assert.equal(artifactPage('html', page, 'Page'), page);
	assert.equal(artifactPage('html', page, 'Page', { capture: {} }), page, 'an HTML page is its own capture');
	assert.match(artifactPage('html', page, 'Page', { annotatable: true }) ?? '', /<script data-cairnly-annotate>/);
	assert.match(artifactPage('react', COMPONENT, 'App') ?? '', /A React artifact must export a component/);
	assert.match(artifactPage('slides', DECK, 'Deck') ?? '', /h\(Stage, \{ width: 1920, height: 1080 \}/);
	assert.match(artifactPage('poster', COMPONENT, 'Poster') ?? '', /Poster size must be one of/);
	assert.equal(artifactPage('document', '# Hi', 'Doc'), null);
	assert.equal(artifactPage('plan', '# Plan', 'Plan'), null);
});

test('the probe is one self-installing script and the size floors only catch unreadable text', () => {
	assert.doesNotThrow(() => new Function(ARTIFACT_PROBE_SCRIPT), 'parses as a classic script');
	assert.match(ARTIFACT_PROBE_SCRIPT, /^\(\(\) => \{\n  if \(window\.__cairnlyProbe\) return;/);
	assert.match(ARTIFACT_PROBE_SCRIPT, /window\.__cairnlyProbe = \{ state, size, inspect \};/);
	assert.deepEqual(ARTIFACT_MIN_FONT_PX, { slides: 18, poster: 18, react: 12, html: 12 });
});
