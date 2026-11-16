import test from 'node:test';
import assert from 'node:assert/strict';

import {
	DEFAULT_POSTER_SIZE,
	POSTER_SIZES,
	SLIDE_HEIGHT,
	SLIDE_WIDTH,
	posterArtifactDocument,
	reactArtifactDocument,
	slidesArtifactDocument,
} from '../../src/artifact/index.js';

const DECK = `import { BarChart } from 'recharts';
export default [() => <div className="h-full">One</div>, () => <BarChart width={100} height={100} data={[]} />];
export const notes = ['Open strong'];`;

test('every module artifact page shares the same import map, compiler and error box', () => {
	for (const html of [
		reactArtifactDocument('export default () => <p/>;'),
		slidesArtifactDocument(DECK),
		posterArtifactDocument('export default () => <p/>;'),
	]) {
		assert.match(html, /<script type="importmap">\{"imports":\{"react":"https:\/\/esm\.sh\/react@18\.3\.1"/);
		assert.match(html, /import\('https:\/\/esm\.sh\/sucrase@3\.35\.0'\)/);
		assert.match(html, /function showError\(title, error\)/);
		assert.equal(html.match(/<\/script>/g)?.length, 3, 'source stays inside its script');
	}
});

test('a deck is an array of slides on a fixed 1920x1080 stage, with notes and presenting', () => {
	const html = slidesArtifactDocument(DECK, 'Q3 review');

	assert.equal([SLIDE_WIDTH, SLIDE_HEIGHT].join('x'), '1920x1080');
	assert.match(html, /<title>Q3 review<\/title>/);
	assert.match(html, /"recharts":"https:\/\/esm\.sh\/recharts@/, 'imports in the deck reach the import map');
	assert.match(html, /must export a non-empty array of slide components/);
	assert.match(html, /h\(Stage, \{ width: 1920, height: 1080 \}/);
	assert.match(html, /module\.notes/);
	assert.match(html, /requestFullscreen/);
	assert.match(html, /'ArrowRight'/);
});

test('a poster picks its canvas from a preset or explicit pixels', () => {
	const html = posterArtifactDocument("export const size = 'a4'; export default () => <p/>;", 'AI Day');

	assert.ok(DEFAULT_POSTER_SIZE in POSTER_SIZES);
	assert.deepEqual(POSTER_SIZES.a4, { width: 1240, height: 1754 });
	assert.match(html, /const SIZES = \{"a4":\{"width":1240,"height":1754\}/);
	assert.match(html, /module\.size \?\? "portrait"/);
	assert.match(html, /Poster size must be one of/);
});
