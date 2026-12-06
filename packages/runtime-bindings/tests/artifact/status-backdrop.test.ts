import test from 'node:test';
import assert from 'node:assert/strict';

import {
	ARTIFACT_STATUS_MESSAGE,
	artifactPage,
	parseArtifactStatus,
	posterArtifactDocument,
	reactArtifactDocument,
	slidesArtifactDocument,
} from '../../src/artifact/index.js';
import { backdropStyle } from '../../src/artifact/module-page.js';

const COMPONENT = 'export default () => <p>Hi</p>;';

test('status messages parse, and anything else is ignored', () => {
	assert.deepEqual(parseArtifactStatus({ type: ARTIFACT_STATUS_MESSAGE, state: 'rendered' }), { state: 'rendered' });
	assert.deepEqual(
		parseArtifactStatus({ type: ARTIFACT_STATUS_MESSAGE, state: 'error', title: 'Runtime error', message: 'x is not defined' }),
		{ state: 'error', title: 'Runtime error', message: 'x is not defined' },
	);
	assert.deepEqual(parseArtifactStatus({ type: ARTIFACT_STATUS_MESSAGE, state: 'error' }), {
		state: 'error',
		title: 'Error',
		message: '',
	});
	assert.equal(parseArtifactStatus({ type: ARTIFACT_STATUS_MESSAGE, state: 'loading' }), null);
	assert.equal(parseArtifactStatus({ type: 'cairnly-artifact-sandbox:ready' }), null);
	assert.equal(parseArtifactStatus('rendered'), null);
	assert.equal(parseArtifactStatus(null), null);
});

test('module pages report rendered and errors to the host only when asked', () => {
	for (const build of [reactArtifactDocument, slidesArtifactDocument, posterArtifactDocument]) {
		const reporting = build(COMPONENT, 'T', { reportStatus: true });
		assert.match(reporting, new RegExp(`type: "${ARTIFACT_STATUS_MESSAGE}"`));
		assert.match(reporting, /if \(window\.parent === window\) return;/);
		assert.match(reporting, /reportStatus\('error', \{ title, message: String\(error\) \}\)/);
		assert.match(reporting, /if \(!failed\) reportStatus\('rendered'\)/);

		const quiet = build(COMPONENT, 'T');
		assert.match(quiet, /const reportStatus = \(\) => \{\};/);
		assert.doesNotMatch(quiet, new RegExp(ARTIFACT_STATUS_MESSAGE));
	}
});

test('an HTML artifact reports rendered once loaded, before its closing body tag', () => {
	const html = '<!doctype html><html><body><h1>Hi</h1></body></html>';
	assert.equal(artifactPage('html', html, 'T'), html);
	const page = artifactPage('html', html, 'T', { reportStatus: true })!;
	assert.match(page, new RegExp(`<h1>Hi</h1><script>[\\s\\S]*${ARTIFACT_STATUS_MESSAGE}[\\s\\S]*</script>\\n</body>`));
});

test('decks and posters sit on the host backdrop when given one', () => {
	const backdrop = { background: 'rgb(250, 250, 250)', foreground: 'oklch(0.2 0 0)' };
	const poster = posterArtifactDocument(COMPONENT, 'T', { backdrop });
	assert.match(poster, /--cairnly-backdrop: rgb\(250, 250, 250\); --cairnly-backdrop-fg: oklch\(0\.2 0 0\);/);
	assert.match(poster, /body \{ background: var\(--cairnly-backdrop, #d4d4d8\); \}/);
	assert.match(poster, /box-shadow: var\(--cairnly-stage-shadow, /);

	const deck = slidesArtifactDocument(COMPONENT, 'T', { backdrop });
	assert.match(deck, /body \{ background: var\(--cairnly-backdrop, #0b0d12\); color: var\(--cairnly-backdrop-fg, #e5e7eb\); \}/);
	assert.match(deck, /html:fullscreen, html:fullscreen body \{ background: #000; \}/);

	// Without one, the page keeps its own backdrop.
	assert.doesNotMatch(posterArtifactDocument(COMPONENT, 'T'), /--cairnly-backdrop:/);
});

test('a backdrop that is not a plain colour is dropped, so it cannot break out of the style', () => {
	assert.equal(backdropStyle({ background: 'red; } body { display: none', foreground: '#000' }), '');
	assert.equal(backdropStyle({ background: '#fff', foreground: 'url(https://example.com/x.png)' }), '');
	assert.equal(backdropStyle({ background: '</style><script>alert(1)</script>', foreground: '#000' }), '');
	assert.match(backdropStyle({ background: '#fafafa', foreground: 'rgb(9 9 11)' }), /--cairnly-backdrop: #fafafa;/);
});
